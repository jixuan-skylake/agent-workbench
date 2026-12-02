/**
 * Private RPC for the single Electron utility process that owns SQLite. The main
 * process waits for confirmed startup before sending work, never restarts or
 * replays a command, and treats loss of a posted response as an unknown result.
 */
import { randomUUID } from "node:crypto";
import type { ResolvedDirectory } from "../coordinator/store.js";
import type {
  AddMember,
  AddMemberOutcome,
  Connection,
  CreateProject,
  Event,
  GetProject,
  ListEvents,
  Project,
  RegisterConnection,
  Result,
  StoredProjectSnapshot,
} from "../shared/contracts.js";

import type { PublicCommand } from "../shared/validation.js";

export type ReceiptValue<T extends PublicCommand> = T extends {
  op: "registerConnection";
}
  ? Connection
  : T extends { op: "createProject" }
    ? StoredProjectSnapshot
    : AddMemberOutcome;

export interface CoordinatorCloseResult {
  exitObserved: boolean;
}

export interface WorkerRuntime {
  arch: string;
  node: string;
  electron: string;
  modules: string;
  napi: string;
}

export interface CoordinatorCommands {
  registerConnection: [args: [RegisterConnection], value: Connection];
  listConnections: [args: [], value: Connection[]];
  lookupReceipt: [
    args: [PublicCommand],
    value: ReceiptValue<PublicCommand> | null,
  ];
  createProject: [
    args: [CreateProject, ResolvedDirectory],
    value: StoredProjectSnapshot,
  ];
  listProjects: [args: [], value: Project[]];
  getProject: [args: [GetProject], value: StoredProjectSnapshot];
  addMember: [args: [AddMember], value: AddMemberOutcome];
  listEvents: [args: [ListEvents], value: Event[]];
  close: [args: [], value: null];
}

type Method = keyof CoordinatorCommands;
type AnyResult = Result<unknown>;
const timeoutMs = 10_000;
const closeTimeoutMs = 1_500;
const exitWaitMs = 500;
const terminationAttempts = 2;

interface Transport {
  postMessage(message: unknown): boolean | void;
  kill(): boolean;
  on(event: "message", callback: (message: unknown) => void): unknown;
  on(event: "exit", callback: () => void): unknown;
  on(event: "error", callback: () => void): unknown;
}

interface Pending {
  timer: NodeJS.Timeout;
  resolve: (result: AnyResult) => void;
}

function unavailable(outcomeUnknown = false): Result<never> {
  return {
    ok: false,
    error: {
      code: "SERVICE_UNAVAILABLE",
      message: outcomeUnknown
        ? "操作结果未知。请完整重启工作台后查询同一请求的回执。"
        : "本地协调服务不可用，请完整重启工作台。",
      ...(outcomeUnknown ? { reason: "outcome-unknown" } : {}),
    },
  };
}

function isResult(value: unknown): value is AnyResult {
  if (!value || typeof value !== "object" || !("ok" in value)) return false;
  if (value.ok === true) return "value" in value;
  if (value.ok !== false || !("error" in value)) return false;
  const error = value.error;
  return (
    !!error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    "message" in error &&
    typeof error.message === "string"
  );
}

export class CoordinatorClient {
  readonly #pending = new Map<string, Pending>();
  readonly #unavailableListeners = new Set<() => void>();
  readonly #startup = Promise.withResolvers<Result<WorkerRuntime>>();
  readonly #startupTimer: NodeJS.Timeout;
  #started = false;
  #terminal: Result<never> | undefined;
  readonly #exit = Promise.withResolvers<void>();
  #exitObserved = false;
  #cleanup: Promise<void> | undefined;
  #closing: Promise<CoordinatorCloseResult> | undefined;

  constructor(private readonly transport: Transport) {
    this.#startupTimer = setTimeout(() => this.#stop(true), timeoutMs);
    transport.on("message", (message) => this.#receive(message));
    transport.on("exit", () => {
      this.#exitObserved = true;
      this.#exit.resolve();
      this.#stop(false);
    });
    // Electron follows a fatal V8 error with exit. Do not read or log the
    // diagnostic report, as it can contain process and local machine details.
    transport.on("error", () => this.#stop(true));
  }

  ready(): Promise<Result<WorkerRuntime>> {
    return this.#startup.promise;
  }

  /** One-shot process-loss notification for transient state owned by main.
   * Registrations after a terminal failure are notified immediately.
   */
  onUnavailable(listener: () => void): void {
    if (this.#terminal) this.#notifyUnavailable(listener);
    else this.#unavailableListeners.add(listener);
  }

  async call<M extends Exclude<Method, "close">>(
    method: M,
    ...args: CoordinatorCommands[M][0]
  ): Promise<Result<CoordinatorCommands[M][1]>> {
    const ready = await this.ready();
    if (!ready.ok) return ready;
    if (this.#terminal) return this.#terminal;
    if (this.#closing) return unavailable();
    // Each reply is correlated to exactly one private method invocation.
    return this.#send(method, args, timeoutMs) as Promise<
      Result<CoordinatorCommands[M][1]>
    >;
  }

  close(): Promise<CoordinatorCloseResult> {
    // Concurrent quit attempts share cleanup. After an unconfirmed result the
    // same process handle may be retried, but command admission stays closed.
    return (this.#closing ??= this.#closeOnce().finally(() => {
      this.#closing = undefined;
    }));
  }

  async #closeOnce(): Promise<CoordinatorCloseResult> {
    if (!this.#terminal) {
      // A starting worker can receive close after opening SQLite. Wait for its
      // acknowledgement when possible, then verify actual process exit below.
      await this.#send("close", [], closeTimeoutMs);
    }
    this.#stop(false);
    await this.#terminate();
    return { exitObserved: this.#exitObserved };
  }

  #terminate(): Promise<void> {
    return (this.#cleanup ??= this.#terminateOnce().finally(() => {
      this.#cleanup = undefined;
    }));
  }

  async #terminateOnce(): Promise<void> {
    for (
      let attempt = 0;
      attempt < terminationAttempts && !this.#exitObserved;
      attempt++
    ) {
      try {
        // Both true and false can precede exit. Only the owned utility
        // process's event can confirm it no longer holds the database.
        this.transport.kill();
      } catch {
        // A failed request still leaves exit unconfirmed. Stay bounded below.
      }
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(timeout.resolve, exitWaitMs);
      try {
        await Promise.race([this.#exit.promise, timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  #send(method: Method, args: unknown[], timeout: number): Promise<AnyResult> {
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers<AnyResult>();
    const timer = setTimeout(() => this.#stop(true), timeout);
    this.#pending.set(id, { timer, resolve });
    try {
      if (this.transport.postMessage({ id, method, args }) === false)
        this.#stop(true);
    } catch {
      this.#stop(true);
    }
    return promise;
  }

  #receive(message: unknown): void {
    if (
      this.#terminal ||
      !message ||
      typeof message !== "object" ||
      !("id" in message) ||
      typeof message.id !== "string" ||
      !("result" in message) ||
      !isResult(message.result)
    )
      return;
    const { id, result } = message;
    if (id === "ready") {
      if (this.#started) return;
      this.#started = true;
      clearTimeout(this.#startupTimer);
      this.#startup.resolve(result as Result<WorkerRuntime>);
      if (!result.ok) this.#stop(true);
      return;
    }
    if (!this.#started) return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(id);
    pending.resolve(result);
  }

  #stop(kill: boolean): void {
    if (this.#terminal) return;
    this.#terminal = unavailable();
    clearTimeout(this.#startupTimer);
    this.#startup.resolve(this.#terminal);
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(unavailable(true));
    }
    this.#pending.clear();
    const listeners = Array.from(this.#unavailableListeners);
    this.#unavailableListeners.clear();
    for (const listener of listeners) this.#notifyUnavailable(listener);
    if (kill) void this.#terminate();
  }

  #notifyUnavailable(listener: () => void): void {
    try {
      listener();
    } catch {
      // External teardown cannot block cleanup of the database process.
    }
  }
}
