/**
 * The main-process end of the eight public capabilities. A registered window's
 * live main frame and exact trusted URL confer access. A per-document owner
 * binds the native directory chooser result to that page until it is replaced,
 * consumed or expired. Persistent receipt authorization is intentionally wider.
 */
import type { CoordinatorClient, ReceiptValue } from "./coordinator-client.js";
import {
  DirectoryLeases,
  inspectDirectory,
  verifyDirectory,
} from "./directories.js";
import type {
  CreateProject,
  ProjectSnapshot,
  Result,
  StoredProjectSnapshot,
  WorkbenchAPI,
} from "../shared/contracts.js";
import {
  validateAddMember,
  validateCreateProject,
  validateGetProject,
  validateListEvents,
  validateRegisterConnection,
  validateRecoveryOptions,
  type PublicCommand,
} from "../shared/validation.js";

export const methods = [
  "registerConnection",
  "listConnections",
  "chooseDirectory",
  "createProject",
  "listProjects",
  "getProject",
  "addMember",
  "listEvents",
] as const satisfies readonly (keyof WorkbenchAPI)[];

export type BridgeMethod = (typeof methods)[number];
interface Frame {
  readonly url: string;
}
interface Sender {
  readonly mainFrame: Frame;
}
interface Source {
  sender: Sender;
  senderFrame: Frame | null;
}
interface WindowOwner {
  owner: symbol;
  chooseDirectory: () => Promise<string | null>;
}
interface Flight {
  owner: symbol;
  payloadKey: string;
  result: Promise<Result<ProjectSnapshot>>;
}

const forbidden = {
  ok: false,
  error: { code: "FORBIDDEN", message: "当前页面无权调用此功能。" },
} as const;
const invalidArgs = {
  ok: false,
  error: { code: "VALIDATION_ERROR", message: "请求参数数量无效。" },
} as const;
const missingReceipt = {
  ok: false,
  error: {
    code: "NOT_FOUND",
    reason: "receipt-not-found",
    message: "未找到已提交的回执，本次查询没有创建或修改记录。",
  },
} as const;
const directoryUnavailable = {
  ok: false,
  error: {
    code: "DIRECTORY_UNAVAILABLE",
    message: "项目文件夹不可用，请重新选择。",
    field: "directoryToken",
  },
} as const;

function trustedFrame(source: Source, url: string): boolean {
  try {
    return (
      source.senderFrame !== null &&
      source.senderFrame === source.sender.mainFrame &&
      new URL(source.senderFrame.url).href === url
    );
  } catch {
    // A frame can be detached while Electron is delivering the IPC event.
    return false;
  }
}

export class WorkbenchBridge {
  readonly #windows = new Map<Sender, WindowOwner>();
  readonly #flights = new Map<string, Flight>();
  #creating = Promise.resolve();
  #dialogOpen = false;

  constructor(
    private readonly coordinator: Pick<CoordinatorClient, "call">,
    private readonly leases: DirectoryLeases,
    private readonly trustedURL: string,
  ) {}

  addWindow(
    sender: Sender,
    chooseDirectory: WindowOwner["chooseDirectory"],
  ): void {
    this.removeWindow(sender);
    this.#windows.set(sender, { owner: Symbol(), chooseDirectory });
  }

  reloadWindow(sender: Sender): void {
    const state = this.#windows.get(sender);
    if (state) this.addWindow(sender, state.chooseDirectory);
  }

  removeWindow(sender: Sender): void {
    const state = this.#windows.get(sender);
    if (state) this.leases.clearOwner(state.owner);
    this.#windows.delete(sender);
  }

  invoke<M extends BridgeMethod>(
    method: M,
    source: Source,
    ...args: unknown[]
  ): ReturnType<WorkbenchAPI[M]> {
    return this.#invoke(method, source, args) as ReturnType<WorkbenchAPI[M]>;
  }

  async #invoke(
    method: BridgeMethod,
    source: Source,
    args: unknown[],
  ): Promise<Result<unknown>> {
    const state = this.#windows.get(source.sender);
    if (!state || !trustedFrame(source, this.trustedURL)) return forbidden;
    const noArgs =
      method === "chooseDirectory" ||
      method === "listProjects" ||
      method === "listConnections";
    const write =
      method === "registerConnection" ||
      method === "createProject" ||
      method === "addMember";
    const recovery = write && args.length === 2;
    if (recovery) {
      const options = validateRecoveryOptions(args[1]);
      if (!options.ok) return options;
    } else if (args.length !== (noArgs ? 0 : 1)) {
      return invalidArgs;
    }
    switch (method) {
      case "chooseDirectory":
        return this.#choose(source.sender, state);
      case "registerConnection": {
        const parsed = validateRegisterConnection(args[0]);
        if (!parsed.ok) return parsed;
        return recovery
          ? this.#recover({ op: method, ...parsed.value })
          : this.coordinator.call(method, parsed.value);
      }
      case "listConnections":
        return this.coordinator.call(method);
      case "createProject": {
        const parsed = validateCreateProject(args[0]);
        if (!parsed.ok) return parsed;
        return recovery
          ? this.#withDirectory(
              await this.#recover({ op: method, ...parsed.value }),
            )
          : this.#create(source.sender, state, parsed.value);
      }
      case "listProjects":
        return this.coordinator.call(method);
      case "getProject": {
        const parsed = validateGetProject(args[0]);
        return parsed.ok
          ? this.#withDirectory(
              await this.coordinator.call(method, parsed.value),
            )
          : parsed;
      }
      case "addMember": {
        const parsed = validateAddMember(args[0]);
        if (!parsed.ok) return parsed;
        return recovery
          ? this.#recover({ op: method, ...parsed.value })
          : this.coordinator.call(method, parsed.value);
      }
      case "listEvents": {
        const parsed = validateListEvents(args[0]);
        return parsed.ok ? this.coordinator.call(method, parsed.value) : parsed;
      }
    }
  }

  async #choose(sender: Sender, state: WindowOwner) {
    if (this.#dialogOpen) {
      return {
        ok: false,
        error: { code: "CONFLICT", message: "文件夹选择窗口已打开。" },
      } as const;
    }
    this.#dialogOpen = true;
    try {
      const selectedPath = await state.chooseDirectory();
      if (this.#windows.get(sender) !== state) return forbidden;
      // Cancellation leaves the previous selection and its lease alone.
      if (selectedPath === null) return { ok: true, value: null } as const;
      const directory = await inspectDirectory(selectedPath);
      if (this.#windows.get(sender) !== state) return forbidden;
      return directory
        ? ({
            ok: true,
            value: this.leases.choose(state.owner, directory),
          } as const)
        : directoryUnavailable;
    } catch {
      return directoryUnavailable;
    } finally {
      this.#dialogOpen = false;
    }
  }

  async #withDirectory(
    result: Result<StoredProjectSnapshot>,
  ): Promise<Result<ProjectSnapshot>> {
    if (!result.ok) return result;
    const directory = await inspectDirectory(result.value.project.rootPath);
    return {
      ok: true,
      value: {
        ...result.value,
        directoryStatus: directory ? "available" : "unavailable",
      },
    };
  }

  #lookup<T extends PublicCommand>(
    command: T,
  ): Promise<Result<ReceiptValue<T> | null>> {
    // The store rejects a different operation or payload before returning a
    // receipt. The discriminant therefore identifies the stored result type.
    return this.coordinator.call("lookupReceipt", command) as Promise<
      Result<ReceiptValue<T> | null>
    >;
  }

  async #recover<T extends PublicCommand>(
    command: T,
  ): Promise<Result<ReceiptValue<T>>> {
    // Recovery is independent of the first-write queue and lease ownership.
    // Only a committed receipt can succeed. A miss never invokes a write.
    const result = await this.#lookup(command);
    if (!result.ok) return result;
    return result.value === null
      ? missingReceipt
      : { ok: true, value: result.value };
  }

  async #readOtherOwnerReceipt(
    input: CreateProject,
  ): Promise<Result<ProjectSnapshot>> {
    const receipt = await this.#lookup({ op: "createProject", ...input });
    if (!receipt.ok) return receipt;
    return receipt.value === null
      ? forbidden
      : this.#withDirectory({ ok: true, value: receipt.value });
  }

  #create(
    sender: Sender,
    state: WindowOwner,
    input: CreateProject,
  ): Promise<Result<ProjectSnapshot>> {
    // The shared validator builds this bounded object with fields in a fixed
    // order. Exact equality here matches store's canonical receipt semantics
    // without maintaining a second durable hashing format in the main process.
    const payloadKey = JSON.stringify(input);
    const flight = this.#flights.get(input.requestId);
    if (flight) {
      if (flight.payloadKey !== payloadKey) {
        return Promise.resolve({
          ok: false,
          error: {
            code: "CONFLICT",
            message: "此请求标识已用于不同的操作或内容。",
            field: "requestId",
          },
        });
      }
      // A separate document may only replay a committed receipt. Sharing the
      // original promise across owners would bypass an uncommitted lease.
      return flight.owner === state.owner
        ? flight.result
        : this.#readOtherOwnerReceipt(input);
    }

    // Serialize receipt/identity verification through insertion across request
    // IDs. Store independently checks live directory aliases in its transaction.
    const work = this.#creating.then(() =>
      this.#createOnce(sender, state, input),
    );
    const result = work.finally(() => this.#flights.delete(input.requestId));
    this.#flights.set(input.requestId, {
      owner: state.owner,
      payloadKey,
      result,
    });
    this.#creating = work.then(
      () => {},
      () => {},
    );
    return result;
  }

  async #createOnce(
    sender: Sender,
    state: WindowOwner,
    input: CreateProject,
  ): Promise<Result<ProjectSnapshot>> {
    const receipt = await this.#lookup({ op: "createProject", ...input });
    if (!receipt.ok) return receipt;
    if (receipt.value)
      return this.#withDirectory({ ok: true, value: receipt.value });
    if (this.#windows.get(sender) !== state) return forbidden;

    const lease = this.leases.resolve(state.owner, input.directoryToken);
    if (!lease.ok) return lease;
    const directory = await verifyDirectory(lease.value);
    if (this.#windows.get(sender) !== state) return forbidden;
    // Expiration, replacement and document teardown can occur during stat.
    const active = this.leases.resolve(state.owner, input.directoryToken);
    if (!active.ok) return active;
    if (!directory) return directoryUnavailable;

    const result = await this.coordinator.call(
      "createProject",
      input,
      directory,
    );
    if (result.ok) this.leases.consume(state.owner, input.directoryToken);
    return this.#withDirectory(result);
  }
}
