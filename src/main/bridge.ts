/**
 * The main-process dispatch boundary for public capabilities. A registered window's
 * live main frame and exact trusted URL confer access. A per-document owner
 * binds the native directory chooser result to that page until it is replaced,
 * consumed or expired. Catalog activity is bound independently to each live
 * document and passes only projected states and rows. Persistent receipt
 * authorization is intentionally wider.
 */
import { Catalog, type CatalogRootMatch } from "../catalog/catalog.js";
import {
  CATALOG_SOURCES,
  validateCatalogTarget,
  validateCloseCatalog,
  validateOpenCatalog,
  validateReadCatalog,
  type CatalogFailureReason,
  type Source as CatalogSource,
  type SourceState,
} from "../shared/catalog.js";
import {
  MacCatalogPorts,
  catalogServiceUnavailable,
  type CatalogSourceAdapter,
  type CatalogWindow,
  type CodexCatalogSourceAdapter,
} from "./catalog-ports.js";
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

const catalogMethods = [
  "openCatalog",
  "closeCatalog",
  "grantCatalogSource",
  "revokeCatalogSource",
  "readCatalog",
] as const;
type CatalogMethod = (typeof catalogMethods)[number];

export const methods = [
  "registerConnection",
  "listConnections",
  "chooseDirectory",
  "createProject",
  "listProjects",
  "getProject",
  "addMember",
  "listEvents",
  ...catalogMethods,
] as const satisfies readonly Exclude<
  keyof WorkbenchAPI,
  "onCatalogInvalidated"
>[];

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
  window?: CatalogWindow;
  frame?: Frame;
  catalog: Catalog;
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
  #catalogStopped = false;
  readonly #captureLocks = new Set<CatalogSource>();

  constructor(
    private readonly coordinator: Pick<CoordinatorClient, "call">,
    private readonly leases: DirectoryLeases,
    private readonly trustedURL: string,
    private readonly catalogOptions: {
      sourceAdapter?: CatalogSourceAdapter;
      /** Optional Codex reader. main passes one only for a gated test or
       * G3 candidate construct; production passes none, so Codex is
       * published as "disabled" and no source is enabled silently. */
      codexAdapter?: CodexCatalogSourceAdapter;
      pageSize?: 1 | 25;
    } = {},
  ) {}

  addWindow(
    sender: Sender,
    chooseDirectory: WindowOwner["chooseDirectory"],
    window?: CatalogWindow,
  ): void {
    this.removeWindow(sender);
    const owner = Symbol();
    // Each document gets its own ports and catalog. Settings from the outgoing
    // renderer cannot leak into a new owner even if the window is unchanged.
    const live = (): boolean => this.#catalogDocumentIsLive(sender, state);
    const ports = new MacCatalogPorts(
      this.coordinator,
      owner,
      {
        confirmRead: (scope) =>
          window?.confirmRead(scope) ?? Promise.resolve("cancelled"),
        confirmCodexRead: (scope) =>
          window?.confirmCodexRead?.(scope) ?? Promise.resolve("cancelled"),
        sendInvalidation: (notice) =>
          window?.sendInvalidation({
            ...notice,
            state: this.#publishedState(notice.state),
          }),
      },
      live,
      (source) =>
        !live() || this.#catalogStopped
          ? "service-unavailable"
          : this.#captureLocks.has(source)
            ? "capture-locked"
            : null,
      this.catalogOptions.sourceAdapter,
      this.catalogOptions.codexAdapter,
    );
    const state: WindowOwner = {
      owner,
      chooseDirectory,
      window,
      catalog: new Catalog(ports, { pageSize: this.catalogOptions.pageSize }),
    };
    this.#windows.set(sender, state);
  }

  reloadWindow(sender: Sender): void {
    const state = this.#windows.get(sender);
    if (state) this.addWindow(sender, state.chooseDirectory, state.window);
  }

  removeWindow(sender: Sender): void {
    const state = this.#windows.get(sender);
    this.#windows.delete(sender);
    if (state) {
      this.leases.clearOwner(state.owner);
      state.catalog.dropOwner(state.owner);
    }
  }

  /** Called only by a trusted host or test fixture, never dispatched over IPC. */
  setCatalogCaptureLock(source: CatalogSource, locked: boolean): void {
    if (!locked) {
      this.#captureLocks.delete(source);
      return;
    }
    if (this.#captureLocks.has(source)) return;
    this.#captureLocks.add(source);
    for (const { owner, catalog } of this.#windows.values()) {
      catalog.invalidateSource(owner, source, "capture-locked");
    }
  }

  /**
   * Called only by the trusted Codex client (never dispatched over IPC) when
   * the reader of one read session is lost while idle. Each window's catalog
   * compares the exact session object, so only the matching current Codex
   * grant is cleared; Claude and other windows are untouched.
   */
  invalidateCodexSession(
    session: AbortSignal,
    reason: CatalogFailureReason,
  ): void {
    for (const { owner, catalog } of this.#windows.values()) {
      if (catalog.invalidateCodexSession(owner, session, reason)) return;
    }
  }

  /** Worker failure or quit ends all catalog grants and seals new admission. */
  stopCatalog(): void {
    if (this.#catalogStopped) return;
    this.#catalogStopped = true;
    for (const { owner, catalog } of this.#windows.values()) {
      for (const source of CATALOG_SOURCES) {
        catalog.invalidateSource(owner, source, "service-unavailable");
      }
    }
  }

  /** Main-only test hook. Resolve the bound sender's current document at
   * call time, including its live frame, trusted URL and capture state.
   * Claude, and Codex for the G3 exact-identity check (P3 R1), are answered;
   * the result is only a boolean and a 0/1 count, never an id or a row.
   */
  matchCatalogRootForTest(
    sender: Sender,
    viewId: unknown,
    source: unknown,
    expectedUuid: unknown,
  ): CatalogRootMatch {
    const state = this.#windows.get(sender);
    if (
      !state ||
      (source !== "claude-code" && source !== "codex") ||
      this.#catalogStopped ||
      this.#captureLocks.has(source) ||
      !this.#catalogDocumentIsLive(sender, state)
    )
      return { matched: false, count: 0 };
    return state.catalog.matchPublishedRoot(
      state.owner,
      viewId,
      source,
      expectedUuid,
    );
  }

  #catalogDocumentIsLive(sender: Sender, state: WindowOwner): boolean {
    return (
      this.#windows.get(sender) === state &&
      (state.window?.isLive() ?? true) &&
      trustedFrame(
        { sender, senderFrame: state.frame ?? null },
        this.trustedURL,
      )
    );
  }

  #publishedState(state: SourceState): SourceState {
    // Without a Codex reader the core keeps Codex at its fixed initial
    // unavailable state. Name the real cause: the reader is deliberately off
    // in this build, not an endpoint failure. Same revision, nothing new.
    if (
      state.source === "codex" &&
      !this.catalogOptions.codexAdapter &&
      state.status === "unavailable" &&
      state.reason === "endpoint-unavailable"
    )
      return { ...state, reason: "disabled" };
    // The portable core starts the supported Claude grant flow at ungranted.
    // In this build the adapter is optional. Reflect the actual integration
    // status from the first observation, without fabricating any revision.
    if (state.status !== "ungranted" || state.reason !== null) return state;
    if (this.#captureLocks.has(state.source))
      return { ...state, reason: "capture-locked" };
    return !this.catalogOptions.sourceAdapter && state.source === "claude-code"
      ? { ...state, status: "unavailable", reason: "not-integrated" }
      : state;
  }

  async #catalog(
    method: CatalogMethod,
    { sender, senderFrame }: Source,
    state: WindowOwner,
    input: unknown,
  ): Promise<Result<unknown>> {
    if (senderFrame === null) return forbidden;
    state.frame ??= senderFrame;
    if (!this.#catalogDocumentIsLive(sender, state)) return forbidden;

    const result = await this.#catalogCall(method, state, input);
    if (!this.#catalogDocumentIsLive(sender, state)) {
      state.catalog.dropOwner(state.owner);
      return forbidden;
    }
    return result.ok && this.#catalogStopped && method !== "closeCatalog"
      ? catalogServiceUnavailable
      : result;
  }

  async #catalogCall(
    method: CatalogMethod,
    { catalog, owner }: WindowOwner,
    input: unknown,
  ): Promise<Result<unknown>> {
    // Validate before any operation. Never pass a renderer-supplied project
    // path, registration lease or source settings to the native ports.
    switch (method) {
      case "openCatalog": {
        const parsed = validateOpenCatalog(input);
        if (!parsed.ok) return parsed;
        if (this.#catalogStopped) return catalogServiceUnavailable;
        const result = await catalog.open(
          owner,
          parsed.value.n,
          parsed.value.projectId,
        );
        if (this.#catalogStopped) {
          catalog.dropOwner(owner);
          return catalogServiceUnavailable;
        }
        if (!result.ok) return result;
        // An already-active host lock also applies to newly opened views.
        // This is their initial observation; Trusted ports still enforce it
        // and only core transitions can issue subsequent revisions.
        return {
          ok: true,
          value: {
            viewId: result.value.viewId,
            sources: result.value.sources.map((source) =>
              this.#publishedState(source),
            ),
          },
        };
      }
      case "closeCatalog": {
        const parsed = validateCloseCatalog(input);
        return parsed.ok ? catalog.close(owner, parsed.value.n) : parsed;
      }
      case "readCatalog": {
        const parsed = validateReadCatalog(input);
        if (!parsed.ok) return parsed;
        return this.#catalogStopped
          ? catalogServiceUnavailable
          : catalog.read(owner, parsed.value);
      }
      case "grantCatalogSource":
      case "revokeCatalogSource": {
        const parsed = validateCatalogTarget(input);
        if (!parsed.ok) return parsed;
        if (this.#catalogStopped) return catalogServiceUnavailable;
        if (method === "grantCatalogSource") {
          const result = await catalog.grant(owner, parsed.value);
          return result.ok
            ? {
                ok: true,
                value: {
                  ...result.value,
                  state: this.#publishedState(result.value.state),
                },
              }
            : result;
        }
        const result = await catalog.revoke(owner, parsed.value);
        return result.ok
          ? {
              ok: true,
              value: { state: this.#publishedState(result.value.state) },
            }
          : result;
      }
    }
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
      case "openCatalog":
      case "closeCatalog":
      case "grantCatalogSource":
      case "revokeCatalogSource":
      case "readCatalog":
        return this.#catalog(method, source, state, args[0]);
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
