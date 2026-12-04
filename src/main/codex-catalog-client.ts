/**
 * Main-process Codex catalog client (design V3 §2/§5/§7, decisions V1.2).
 *
 * Responsibility: own the single Codex read helper of the application. For a
 * Codex read session it verifies the pinned component and the default
 * profile from metadata, runs one short-lived strict startup-config check,
 * then starts one stdio app-server, speaks only the P1 protocol frames, and
 * stops the process through an exit barrier. It returns projected pages to
 * the catalog through the Codex source adapter and never exposes raw frames.
 *
 * Why main parses directly: main already owns the ChildProcess and its exit
 * event, which is the only proof that the helper is gone. Raw lines are
 * bounded (1 MiB per line, 64 frames and 32 other notifications per request,
 * 1 MiB of stderr in total, which is counted and discarded), parsed by the
 * pure P1 classifier and projector, and released immediately. Nothing raw is
 * logged, stored or sent over IPC. The classifier checks only the type of
 * an error's message. It ignores configWarning params, and the projector
 * skips previews, names, paths and turns.
 *
 * Lifecycle and boundaries:
 * - Production default is closed (`enabled` false): prepareSource reports
 *   not-integrated and nothing is inspected or started. The trusted host can
 *   also enable a synthetic client or a single-project G3 candidate.
 * - At most one owned process at a time (startup check or server). Pages of
 *   one read session (the catalog's stable session AbortSignal) reuse one
 *   server; any other session is refused while a healthy reader exists and is
 *   admitted only after the previous process actually exits and the new scope
 *   is re-verified. A vendor cursor never crosses servers: once a session's
 *   server is gone, that session can only fail.
 * - The session signal aborting is an expected stop (refresh, revoke, lock,
 *   close, navigation, or the catalog ending the walk) and is never reported
 *   as a failure. A reader lost while idle (unexpected exit, configWarning,
 *   idle or lifetime timeout, protocol violation) is reported once to the
 *   session-lost listener with that exact session, so a late event can only
 *   clear the grant that owns it.
 * - Exit barrier: seal publication, end stdin, wait 3 s for `exit`, then
 *   ChildProcess.kill("SIGTERM") and 3 s, then kill("SIGKILL") and 2 s. Only
 *   the exit event releases admission; an `error`, closed pipes or kill()
 *   returning true are not exits. Without an exit the handle keeps admission
 *   closed for the app lifetime; close() may wait on the same handle again.
 *   Signals go only through the owned handle, never by PID, and never to any
 *   other Codex process.
 * - Recheck the component, profile and existing index after preparing the
 *   private directories, between processes and after every page. The host
 *   also checks scope before a read. A replacement stops publication. These
 *   samples do not lock the profile or freeze the index across pages.
 * - Launch cancellation: after every await, and immediately before each
 *   spawn, the launch re-checks that it is still the reserved launch of a
 *   live session in an open client; otherwise it starts no process. A check
 *   that already runs is reclaimed through its own exit barrier.
 * - The startup-config check counts as finished only when its process has
 *   exited AND both stdout and stderr have ended (any order), within one
 *   time limit; only then is its single line projected. Trailing data, late
 *   stderr over budget, a stream error or pipes that never end fail closed
 *   and no server starts. Closed pipes alone never count as an exit.
 * - Publication: a parsed page is returned only if, after the final identity
 *   recheck, the same helper is still the ready reader of the same live
 *   session in an open client. Otherwise the page is dropped and the reason
 *   the helper was sealed (e.g. source-error for configWarning) is returned.
 * - The private cwd and TMPDIR are fresh 0700 directories under the trusted
 *   work root, outside the profile; they are removed only while still empty.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  CodexBoundScope,
  CodexScopedPage,
  ProjectScope,
  SourceInstance,
  SourcePreparation,
} from "../catalog/catalog.js";
import {
  CODEX_COMPONENT,
  CodexComponentGate,
  createCodexSystem,
  type CodexComponent,
  type CodexComponentIdentity,
  type CodexSystem,
} from "../catalog/codex-binary.js";
import {
  MAX_CODEX_FRAMES_PER_REQUEST,
  MAX_CODEX_LINE_BYTES,
  MAX_CODEX_NOTIFICATIONS_PER_REQUEST,
  buildInitializeFrame,
  buildInitializedFrame,
  buildThreadListFrame,
  classifyInboundLine,
  codexStopReason,
  isExactAbsoluteDirectory,
  projectThreadList,
  readInitializeResult,
  type CodexPosition,
} from "../catalog/codex-protocol.js";
import {
  MAX_STARTUP_CONFIG_BYTES,
  codexHelperEnv,
  codexPreflightArgv,
  codexServerArgv,
  hasForbiddenParentEnv,
  projectStartupConfig,
} from "../catalog/codex-startup.js";
import type { CatalogFailureReason, R } from "../shared/catalog.js";
import type { Result } from "../shared/contracts.js";

/** Total stderr allowed per owned process; contents are never kept. */
const maxStderrBytes = 1024 * 1024;

/** The subset of a child's readable stream this client relies on. */
export interface CodexStream {
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
}

/** The subset of ChildProcess this client relies on. */
export interface CodexChild {
  readonly pid?: number;
  readonly stdin: {
    write(chunk: string): unknown;
    end(): unknown;
    on(event: "error", listener: (error: unknown) => void): unknown;
  } | null;
  readonly stdout: CodexStream | null;
  readonly stderr: CodexStream | null;
  on(
    event: "exit",
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
  on(event: "error", listener: (error: unknown) => void): unknown;
  kill(signal: "SIGTERM" | "SIGKILL"): boolean;
}

export type CodexSpawn = (
  file: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string> },
) => CodexChild;

/** Milliseconds. Defaults are the V3 §7 values; tests may shorten them. */
export interface CodexTimeouts {
  /** Startup-config check until exit (not specified by V3; same as initialize). */
  preflight: number;
  /** Server spawn until the initialize response. */
  initialize: number;
  page: number;
  idle: number;
  lifetime: number;
  eof: number;
  term: number;
  kill: number;
}

export const CODEX_TIMEOUTS: Readonly<CodexTimeouts> = Object.freeze({
  preflight: 20_000,
  initialize: 20_000,
  page: 10_000,
  idle: 60_000,
  lifetime: 300_000,
  eof: 3_000,
  term: 3_000,
  kill: 2_000,
});

export interface CodexClientOptions {
  /** Real-profile reads are off unless a trusted caller enables them. */
  enabled?: boolean;
  /** Workbench version for clientInfo (package.json). */
  clientVersion: string;
  /** App-private 0700 directory, owned by the current user. */
  workRoot: string;
  home?: () => string;
  /** Parent environment: only key presence is ever checked. */
  environment?: object;
  system?: CodexSystem;
  component?: CodexComponent;
  spawn?: CodexSpawn;
  timeouts?: Partial<CodexTimeouts>;
}

export type CodexSessionLostListener = (
  session: AbortSignal,
  reason: CatalogFailureReason,
) => void;

function failure(reason: CatalogFailureReason): Result<never> {
  return {
    ok: false,
    error: {
      code: "SERVICE_UNAVAILABLE",
      message: "无法读取 Codex 会话目录。",
      reason,
    },
  };
}

function timer(ms: number, callback: () => void): NodeJS.Timeout {
  const handle = setTimeout(callback, ms);
  handle.unref?.();
  return handle;
}

/**
 * One owned OS process and its exit barrier. `exited` becomes true only on
 * the child's exit event (or a spawn error before any process existed).
 */
class OwnedProcess {
  #exit?: { code: number | null; signal: string | null };
  readonly #waiters = new Set<() => void>();
  #barrier?: Promise<boolean>;
  #stopping = false;
  #unconfirmed = false;

  constructor(
    readonly child: CodexChild,
    private readonly timeouts: CodexTimeouts,
    private readonly onExit: () => void,
  ) {
    child.on("exit", (code, signal) => this.#exited({ code, signal }));
    // A spawn failure has no process: nothing can still be running.
    child.on("error", () => {
      if (child.pid === undefined) this.#exited({ code: null, signal: null });
    });
  }

  get exited(): boolean {
    return this.#exit !== undefined;
  }

  get stopping(): boolean {
    return this.#stopping;
  }

  /** A full barrier ended without an exit event: admission stays closed. */
  get unconfirmed(): boolean {
    return this.#unconfirmed && !this.#exit;
  }

  get exitCode(): { code: number | null; signal: string | null } | undefined {
    return this.#exit;
  }

  #exited(info: { code: number | null; signal: string | null }): void {
    if (this.#exit) return;
    this.#exit = info;
    for (const waiter of this.#waiters) waiter();
    this.#waiters.clear();
    this.onExit();
  }

  /** Resolve true on exit within ms, false otherwise. */
  waitExit(ms: number): Promise<boolean> {
    if (this.#exit) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(handle);
        resolve(true);
      };
      const handle = timer(ms, () => {
        this.#waiters.delete(done);
        resolve(false);
      });
      this.#waiters.add(done);
    });
  }

  /** EOF → SIGTERM → SIGKILL on this handle only. True only after exit. */
  stop(): Promise<boolean> {
    this.#stopping = true;
    if (this.#exit) return Promise.resolve(true);
    if (this.#barrier) return this.#barrier;
    const barrier = (async () => {
      try {
        this.child.stdin?.end();
      } catch {
        // A destroyed stdin still leaves the escalation below.
      }
      if (await this.waitExit(this.timeouts.eof)) return true;
      this.#signal("SIGTERM");
      if (await this.waitExit(this.timeouts.term)) return true;
      this.#signal("SIGKILL");
      return this.waitExit(this.timeouts.kill);
    })();
    this.#barrier = barrier;
    void barrier.then((exited) => {
      // Allow a later retry() on the same handle after an unconfirmed exit.
      if (!exited && this.#barrier === barrier) {
        this.#unconfirmed = true;
        this.#barrier = undefined;
      }
    });
    return barrier;
  }

  /** Close/Quit: keep checking the same handle; never start a replacement. */
  async retry(): Promise<boolean> {
    if (this.#exit) return true;
    if (this.#barrier) return this.#barrier;
    this.#stopping = true;
    this.#signal("SIGKILL");
    return this.waitExit(this.timeouts.kill);
  }

  #signal(signal: "SIGTERM" | "SIGKILL"): void {
    try {
      this.child.kill(signal);
    } catch {
      // kill() may throw on a dead handle; only the exit event is trusted.
    }
  }
}

/**
 * Bounded capture of the startup-config process output. stdout is kept (at
 * most 256 KiB) for the single-line projection; stderr is only counted (at
 * most 1 MiB) and never kept. Overflow, a stream error or a missing stream
 * marks the capture failed and starts the owned barrier.
 */
class DiagnosticOutput {
  readonly #chunks: Buffer[] = [];
  #stdoutBytes = 0;
  #stderrBytes = 0;
  #ended = 0;
  #failed = false;
  #listener?: () => void;

  constructor(owned: OwnedProcess) {
    const { stdin, stdout, stderr } = owned.child;
    const fail = () => {
      if (this.#failed) return;
      this.#failed = true;
      if (!owned.stopping) void owned.stop();
      this.#listener?.();
    };
    // A pipe can fail independently of the process, including during EOF.
    // Keep listeners on every available pipe even if another one is missing.
    stdin?.on("error", fail);
    stdout?.on("error", fail);
    stderr?.on("error", fail);
    if (!stdout || !stderr) {
      this.#failed = true;
      return;
    }
    const ended = () => {
      this.#ended++;
      this.#listener?.();
    };
    stdout.on("data", (chunk) => {
      this.#stdoutBytes += chunk.length;
      if (this.#stdoutBytes > MAX_STARTUP_CONFIG_BYTES) fail();
      else this.#chunks.push(Buffer.from(chunk));
    });
    stderr.on("data", (chunk) => {
      this.#stderrBytes += chunk.length;
      if (this.#stderrBytes > maxStderrBytes) fail();
    });
    stdout.on("end", ended);
    stderr.on("end", ended);
  }

  /** Both streams reached their end within budget. */
  get complete(): boolean {
    return !this.#failed && this.#ended === 2;
  }

  get failed(): boolean {
    return this.#failed;
  }

  onChange(listener: (() => void) | undefined): void {
    this.#listener = listener;
  }

  stdout(): Buffer {
    return Buffer.concat(this.#chunks);
  }
}

type Outcome =
  { ok: true; result: unknown } | { ok: false; reason: CatalogFailureReason };

interface LaunchRecord {
  identity: CodexComponentIdentity;
  profile: SourceInstance;
  state: { dev: bigint; ino: bigint };
}

/**
 * One running app-server bound to one read session and scope. All inbound
 * data is dropped once the helper is sealed (state "stopping").
 */
class CodexHelper {
  state: "starting" | "ready" | "stopping" = "starting";
  /** Why the helper was sealed; set once by terminate(). */
  endReason?: CatalogFailureReason;
  #inflight?: {
    id: number;
    frames: number;
    notices: number;
    timeout: NodeJS.Timeout;
    resolve(outcome: Outcome): void;
  };
  #idleNotices = 0;
  #nextId = 1;
  #stderrBytes = 0;
  #pending: Buffer[] = [];
  #pendingBytes = 0;
  #idle?: NodeJS.Timeout;
  readonly #lifetime: NodeJS.Timeout;
  readonly #decoder = new TextDecoder("utf-8", { fatal: true });

  constructor(
    readonly owned: OwnedProcess,
    readonly session: AbortSignal,
    readonly scope: CodexBoundScope,
    readonly launch: LaunchRecord,
    private readonly timeouts: CodexTimeouts,
    private readonly lost: (reason: CatalogFailureReason) => void,
  ) {
    // ChildProcess error and synchronous write failures do not cover stream
    // errors. Keep these handlers through shutdown: terminate() records only
    // the first cause and only the process exit releases the owned handle.
    const lostPipe = () => this.fail("transport-lost");
    owned.child.stdin?.on("error", lostPipe);
    owned.child.stdout?.on("error", lostPipe);
    owned.child.stderr?.on("error", lostPipe);
    owned.child.stdout?.on("data", (chunk) => this.#stdout(chunk));
    owned.child.stderr?.on("data", (chunk) => {
      this.#stderrBytes += chunk.length;
      if (this.#stderrBytes > maxStderrBytes) this.fail("invalid-response");
    });
    this.#lifetime = timer(timeouts.lifetime, () => this.fail("timeout"));
  }

  nextId(): number {
    return this.#nextId++;
  }

  /** The process ended without being asked to. */
  exitedUnexpectedly(): void {
    this.fail("transport-lost");
  }

  /** Mark the helper ready after initialize and start the idle clock. */
  ready(): void {
    if (this.state !== "starting") return;
    this.state = "ready";
    this.#armIdle();
  }

  /** Write one frame and wait for the response with this id. */
  request(frame: string, id: number, ms: number): Promise<Outcome> {
    const allowed =
      this.state === "ready" || (this.state === "starting" && id === 0);
    if (!allowed)
      return Promise.resolve({
        ok: false,
        reason: this.endReason ?? "transport-lost",
      });
    if (this.#inflight)
      return Promise.resolve({ ok: false, reason: "source-error" });
    clearTimeout(this.#idle);
    return new Promise((resolve) => {
      this.#inflight = {
        id,
        frames: 0,
        notices: 0,
        timeout: timer(ms, () => this.fail("timeout")),
        resolve,
      };
      this.#idleNotices = 0;
      try {
        this.owned.child.stdin?.write(frame);
      } catch {
        this.fail("transport-lost");
      }
    });
  }

  /** A notification-only frame (initialized). */
  notify(frame: string): void {
    try {
      this.owned.child.stdin?.write(frame);
    } catch {
      this.fail("transport-lost");
    }
  }

  /** Failure detected by the helper itself. Idle failures are reported. */
  fail(reason: CatalogFailureReason): void {
    this.terminate(reason, true);
  }

  /**
   * Seal publication and stop the process. An in-flight request receives the
   * failure; otherwise, only for a ready (idle) reader whose session is still
   * live, the session-lost listener is told once. Idempotent.
   */
  terminate(reason: CatalogFailureReason, report: boolean): void {
    if (this.state === "stopping") return;
    const wasReady = this.state === "ready";
    this.state = "stopping";
    this.endReason = reason;
    clearTimeout(this.#idle);
    clearTimeout(this.#lifetime);
    this.#pending = [];
    const inflight = this.#inflight;
    this.#inflight = undefined;
    if (inflight) {
      clearTimeout(inflight.timeout);
      inflight.resolve({ ok: false, reason });
    } else if (report && wasReady && !this.session.aborted) {
      this.lost(reason);
    }
    void this.owned.stop();
  }

  #armIdle(): void {
    clearTimeout(this.#idle);
    if (this.state === "ready")
      this.#idle = timer(this.timeouts.idle, () => this.fail("timeout"));
  }

  #settle(outcome: Outcome): void {
    const inflight = this.#inflight;
    if (!inflight) return this.fail("invalid-response");
    this.#inflight = undefined;
    clearTimeout(inflight.timeout);
    this.#armIdle();
    inflight.resolve(outcome);
  }

  /** Split stdout into complete UTF-8 lines within the byte budget. */
  #stdout(chunk: Buffer): void {
    let start = 0;
    while (this.state !== "stopping") {
      const newline = chunk.indexOf(0x0a, start);
      if (newline < 0) break;
      const part = chunk.subarray(start, newline);
      if (this.#pendingBytes + part.length > MAX_CODEX_LINE_BYTES)
        return this.fail("invalid-response");
      const bytes = this.#pending.length
        ? Buffer.concat([...this.#pending, part])
        : part;
      this.#pending = [];
      this.#pendingBytes = 0;
      let line: string;
      try {
        line = this.#decoder.decode(bytes);
      } catch {
        return this.fail("invalid-response");
      }
      this.#line(line);
      start = newline + 1;
    }
    if (this.state === "stopping" || start >= chunk.length) return;
    const rest = chunk.subarray(start);
    this.#pendingBytes += rest.length;
    if (this.#pendingBytes > MAX_CODEX_LINE_BYTES)
      return this.fail("invalid-response");
    this.#pending.push(Buffer.from(rest));
  }

  #line(line: string): void {
    const inflight = this.#inflight;
    if (inflight && ++inflight.frames > MAX_CODEX_FRAMES_PER_REQUEST)
      return this.fail("invalid-response");
    const inbound = classifyInboundLine(line, inflight?.id ?? null);
    switch (inbound.type) {
      case "violation":
        return this.fail("invalid-response");
      case "notification": {
        // Only the method was read; configWarning params stay untouched.
        if (inbound.stop) return this.fail(codexStopReason(inbound.stop));
        const count = inflight ? ++inflight.notices : ++this.#idleNotices;
        if (count > MAX_CODEX_NOTIFICATIONS_PER_REQUEST)
          return this.fail("invalid-response");
        return;
      }
      case "response":
        return this.#settle({ ok: true, result: inbound.result });
      case "error":
        return this.#settle({ ok: false, reason: inbound.reason });
    }
  }
}

export class CodexCatalogClient {
  readonly #enabled: boolean;
  readonly #clientVersion: string;
  readonly #workRoot: string;
  readonly #home: () => string;
  readonly #environment: object;
  readonly #system: CodexSystem;
  readonly #component: CodexComponent;
  readonly #spawn: CodexSpawn;
  readonly #timeouts: CodexTimeouts;
  readonly #gate: CodexComponentGate;
  /** Sessions that already had a server; they can never start another. */
  readonly #started = new WeakSet<AbortSignal>();
  #closed = false;
  /** Synchronous reservation while one session is being admitted/launched. */
  #launching?: { session: AbortSignal; released: Promise<void> };
  #active?: OwnedProcess;
  #helper?: CodexHelper;
  #lost?: CodexSessionLostListener;

  constructor(options: CodexClientOptions) {
    this.#enabled = options.enabled === true;
    this.#clientVersion = options.clientVersion;
    this.#workRoot = options.workRoot;
    this.#home = options.home ?? homedir;
    this.#environment = options.environment ?? process.env;
    this.#system = options.system ?? createCodexSystem();
    this.#component = options.component ?? CODEX_COMPONENT;
    this.#spawn =
      options.spawn ??
      ((file, args, spawnOptions) =>
        nodeSpawn(file, args, {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          stdio: "pipe",
          shell: false,
          detached: false,
        }));
    this.#timeouts = { ...CODEX_TIMEOUTS, ...(options.timeouts ?? {}) };
    this.#gate = new CodexComponentGate(this.#system, this.#component);
  }

  /** Trusted host wiring (P3): forward lost sessions to the bridge. */
  setSessionLostListener(listener: CodexSessionLostListener): void {
    this.#lost = listener;
  }

  /** No Codex helper here. Component verification may run system tools. */
  async prepareSource(
    project: ProjectScope,
    signal: AbortSignal,
  ): Promise<Result<SourcePreparation>> {
    const unavailable = (
      reason: "not-integrated" | "endpoint-unavailable" | "scope-unverified",
    ): Result<SourcePreparation> => ({
      ok: true,
      value: { available: false, reason },
    });
    if (!this.#enabled) return unavailable("not-integrated");
    if (this.#closed || signal.aborted) return failure("service-unavailable");
    if (
      !isExactAbsoluteDirectory(project.directoryIdentity.canonicalPath) ||
      hasForbiddenParentEnv(this.#environment)
    )
      return unavailable("scope-unverified");
    const verdict = await this.#gate.verify();
    if (this.#closed || signal.aborted) return failure("service-unavailable");
    if (!verdict.ok) return unavailable("endpoint-unavailable");
    const profile = await this.#profile();
    const state = profile && (await this.#stateFile(profile.configRoot));
    if (this.#closed || signal.aborted) return failure("service-unavailable");
    if (!profile || !state) return unavailable("scope-unverified");
    return {
      ok: true,
      value: {
        available: true,
        sourceInstance: profile,
        codexReader: { kind: "bundled-cli", version: this.#component.version },
      },
    };
  }

  /** Recheck component and profile identities before and after each read. */
  async verifyScope(
    scope: CodexBoundScope,
  ): Promise<CatalogFailureReason | null> {
    if (!this.#enabled) return "not-integrated";
    if (this.#closed) return "service-unavailable";
    const inspected = await this.#inspect(scope);
    return inspected.ok ? null : inspected.reason;
  }

  /**
   * One page of the current read session. `session` is the catalog's stable
   * per-snapshot signal: the same object for every page of one session.
   */
  async listCursorPage(
    scope: CodexBoundScope,
    position: CodexPosition,
    limit: number,
    session: AbortSignal,
  ): R<CodexScopedPage> {
    if (!this.#enabled) return failure("not-integrated");
    if (this.#closed || session.aborted) return failure("service-unavailable");
    let helper = this.#helper;
    if (!helper || helper.session !== session) {
      // A session whose server is gone must not replay its vendor cursor.
      if (this.#started.has(session)) return failure("transport-lost");
      // Only a cancelled launch can yield its slot. Reserve synchronously
      // before waiting so no second live successor can pass admission.
      const previous = this.#launching;
      if (previous && !previous.session.aborted)
        return failure("service-unavailable");
      const { promise: released, resolve } = Promise.withResolvers<void>();
      const reservation = { session, released };
      this.#launching = reservation;
      try {
        if (!(await this.#admit(previous?.released)))
          return failure("service-unavailable");
        if (
          this.#closed ||
          session.aborted ||
          this.#launching !== reservation ||
          this.#active
        )
          return failure("service-unavailable");
        this.#started.add(session);
        const launched = await this.#launch(scope, session);
        if (!launched.ok) return launched;
        helper = launched.value;
      } finally {
        if (this.#launching === reservation) this.#launching = undefined;
        resolve();
      }
    } else if (helper.state !== "ready") {
      return failure("transport-lost");
    } else if (helper.scope !== scope) {
      return failure("scope-unverified");
    }

    const cwd = scope.directoryIdentity.canonicalPath;
    const id = helper.nextId();
    let frame: string;
    try {
      frame = buildThreadListFrame({ id, cwd, position, limit });
    } catch {
      helper.terminate("source-error", false);
      return failure("source-error");
    }
    const outcome = await helper.request(frame, id, this.#timeouts.page);
    if (!outcome.ok) {
      helper.terminate(outcome.reason, false);
      return failure(outcome.reason);
    }
    const page = projectThreadList(outcome.result, { cwd, limit });
    if (!page) {
      helper.terminate("invalid-response", false);
      return failure("invalid-response");
    }
    // Publish nothing if the component, profile or index changed meanwhile.
    if (!(await this.#unchanged(helper.launch))) {
      helper.terminate("scope-unverified", false);
      return failure("scope-unverified");
    }
    // Publication point. The recheck above awaited, so a configWarning, exit,
    // timeout, session abort or close may have sealed this reader in between
    // (an idle failure is then already reported to the lost-session listener).
    // Return the parsed page only if the same helper is still the live,
    // ready reader of this exact open session; nothing awaits after this.
    if (
      helper.state !== "ready" ||
      this.#helper !== helper ||
      session.aborted ||
      this.#closed
    )
      return failure(helper.endReason ?? "service-unavailable");
    return { ok: true, value: page };
  }

  /** Quit: close admission permanently and wait for the owned process. */
  async close(): Promise<{ exitObserved: boolean }> {
    this.#closed = true;
    this.#helper?.terminate("service-unavailable", false);
    const active = this.#active;
    if (!active || active.exited) return { exitObserved: true };
    return {
      exitObserved: await (active.stopping ? active.retry() : active.stop()),
    };
  }

  /** Resolve the canonical default profile; never follow an alternative. */
  async #profile(): Promise<SourceInstance | null> {
    if (hasForbiddenParentEnv(this.#environment)) return null;
    const home = this.#home();
    if (!isExactAbsoluteDirectory(home) || home === "/") return null;
    const canonicalHome = await this.#system.realpath(home);
    if (
      !canonicalHome ||
      canonicalHome === "/" ||
      !isExactAbsoluteDirectory(canonicalHome)
    )
      return null;
    const lexical = `${home}/.codex`;
    const stat = await this.#system.lstat(lexical);
    if (!stat || stat.kind !== "directory" || stat.uid !== this.#system.uid())
      return null;
    const canonical = await this.#system.realpath(lexical);
    if (canonical !== `${canonicalHome}/.codex`) return null;
    const again = await this.#system.lstat(canonical);
    if (
      !again ||
      again.kind !== "directory" ||
      again.dev !== stat.dev ||
      again.ino !== stat.ino
    )
      return null;
    return {
      configRoot: canonical,
      device: String(stat.dev),
      inode: String(stat.ino),
    };
  }

  /** The existing index: a regular file owned by the current user. */
  async #stateFile(
    configRoot: string,
  ): Promise<{ dev: bigint; ino: bigint } | null> {
    const stat = await this.#system.lstat(`${configRoot}/state_5.sqlite`);
    return stat && stat.kind === "file" && stat.uid === this.#system.uid()
      ? { dev: stat.dev, ino: stat.ino }
      : null;
  }

  /** Verify the scope without a Codex helper. The gate may run system tools. */
  async #inspect(
    scope: CodexBoundScope,
  ): Promise<
    | { ok: true; record: LaunchRecord }
    | { ok: false; reason: CatalogFailureReason }
  > {
    if (
      scope.source !== "codex" ||
      scope.allowedRead !== "codex-bundled-helper-indexed-thread-list" ||
      scope.codexReader.kind !== "bundled-cli" ||
      scope.codexReader.version !== this.#component.version ||
      !isExactAbsoluteDirectory(scope.directoryIdentity.canonicalPath) ||
      hasForbiddenParentEnv(this.#environment)
    )
      return { ok: false, reason: "scope-unverified" };
    const verdict = await this.#gate.verify();
    if (!verdict.ok) return { ok: false, reason: "endpoint-unavailable" };
    const profile = await this.#profile();
    const expected = scope.sourceInstance;
    const state = profile && (await this.#stateFile(profile.configRoot));
    if (
      !profile ||
      !state ||
      profile.configRoot !== expected.configRoot ||
      profile.device !== expected.device ||
      profile.inode !== expected.inode
    )
      return { ok: false, reason: "scope-unverified" };
    return { ok: true, record: { identity: verdict.identity, profile, state } };
  }

  /** Metadata-only recheck against the identities recorded at launch. */
  async #unchanged(record: LaunchRecord): Promise<boolean> {
    if (!(await this.#gate.unchanged(record.identity))) return false;
    const profile = await this.#profile();
    const state = profile && (await this.#stateFile(profile.configRoot));
    return (
      !!profile &&
      !!state &&
      profile.configRoot === record.profile.configRoot &&
      profile.device === record.profile.device &&
      profile.inode === record.profile.inode &&
      state.dev === record.state.dev &&
      state.ino === record.state.ino
    );
  }

  /**
   * Admission for a new session. A healthy process of another session is
   * never killed; a stopping one is awaited through its own barrier; a handle
   * that never reported exit keeps admission closed.
   */
  async #admit(previous?: Promise<void>): Promise<boolean> {
    if (previous) {
      // Abort can arrive before the old launch has even entered stop().
      // Wait for its finally, bounded even if a metadata lookup stalls.
      // Release alone is insufficient: an unconfirmed child still blocks.
      const released = await new Promise<boolean>((resolve) => {
        const limit = timer(this.#timeouts.preflight, () => resolve(false));
        void previous.then(() => {
          clearTimeout(limit);
          resolve(true);
        });
      });
      if (!released) return false;
    }
    const active = this.#active;
    if (!active || active.exited) return true;
    if (active.unconfirmed || !active.stopping) return false;
    const exited = await active.stop();
    return exited && (!this.#active || this.#active.exited);
  }

  /** Fresh private cwd and TMPDIR, neither inside nor containing the profile. */
  async #directories(
    codexHome: string,
  ): Promise<{ cwd: string; tmp: string } | null> {
    const root = await this.#system.lstat(this.#workRoot);
    const canonicalRoot = await this.#system.realpath(this.#workRoot);
    if (
      !root ||
      root.kind !== "directory" ||
      root.uid !== this.#system.uid() ||
      (root.mode & 0o077) !== 0 ||
      !canonicalRoot ||
      !isExactAbsoluteDirectory(canonicalRoot)
    )
      return null;
    const overlaps = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
    if (
      overlaps(canonicalRoot, codexHome) ||
      overlaps(codexHome, canonicalRoot)
    )
      return null;
    let cwd: string | undefined;
    try {
      cwd = await mkdtemp(join(canonicalRoot, "codex-cwd-"));
      const tmp = await mkdtemp(join(canonicalRoot, "codex-tmp-"));
      return { cwd, tmp };
    } catch {
      if (cwd) await rmdir(cwd).catch(() => {});
      return null;
    }
  }

  /** Remove the private directories only while they are still empty. */
  #cleanup(dirs: { cwd: string; tmp: string }): void {
    void rmdir(dirs.cwd).catch(() => {});
    void rmdir(dirs.tmp).catch(() => {});
  }

  #own(
    args: string[],
    dirs: { cwd: string; tmp: string },
    env: Record<string, string>,
    onExit: () => void,
  ): OwnedProcess | null {
    let child: CodexChild;
    try {
      child = this.#spawn(this.#component.executable, args, {
        cwd: dirs.cwd,
        env,
      });
    } catch {
      return null;
    }
    const owned: OwnedProcess = new OwnedProcess(child, this.#timeouts, () => {
      if (this.#active === owned) this.#active = undefined;
      onExit();
    });
    this.#active = owned;
    return owned;
  }

  /**
   * The startup-config check is complete only when its process has really
   * exited AND both standard streams have ended, so no trailing line or late
   * stderr can be missed. Resolves false on a stream error or overflow, on
   * cancellation (close or session abort), or when the whole check exceeds
   * its time limit: an exit with pipes that never end cannot hang the launch.
   * Closed pipes or kill() results are never taken as an exit.
   */
  #diagnosticComplete(
    preflight: OwnedProcess,
    output: DiagnosticOutput,
    session: AbortSignal,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        session.removeEventListener("abort", check);
        output.onChange(undefined);
        resolve(value);
      };
      const check = () => {
        if (output.failed || session.aborted || this.#closed) finish(false);
        else if (preflight.exited && output.complete) finish(true);
      };
      const limit = timer(this.#timeouts.preflight, () => finish(false));
      session.addEventListener("abort", check);
      output.onChange(check);
      void preflight.waitExit(this.#timeouts.preflight).then(check);
      check();
    });
  }

  /** Startup-config check, then server and initialize, strictly in order. */
  async #launch(
    scope: CodexBoundScope,
    session: AbortSignal,
  ): Promise<Result<CodexHelper>> {
    // Every await below can overlap close() or the session aborting. Before
    // each spawn (and after each await) the launch re-checks that it is still
    // the exact reserved, live, open launch; otherwise it creates nothing.
    const cancelled = () =>
      this.#closed || session.aborted || this.#launching?.session !== session;
    const inspected = await this.#inspect(scope);
    if (!inspected.ok) return failure(inspected.reason);
    if (cancelled()) return failure("service-unavailable");
    const record = inspected.record;
    const codexHome = record.profile.configRoot;
    const dirs = await this.#directories(codexHome);
    if (!dirs) return failure("scope-unverified");
    if (cancelled()) {
      this.#cleanup(dirs);
      return failure("service-unavailable");
    }
    // Directory setup awaited filesystem work after the original proof.
    // Check that same record again before even the first process can run.
    // Cancellation during this check takes precedence over a stale scope.
    const unchanged = await this.#unchanged(record);
    const cancelledBeforeSpawn = cancelled();
    if (!unchanged || cancelledBeforeSpawn) {
      this.#cleanup(dirs);
      return failure(
        cancelledBeforeSpawn ? "service-unavailable" : "scope-unverified",
      );
    }
    const env = codexHelperEnv({
      home: dirname(codexHome),
      codexHome,
      tmpdir: dirs.tmp,
    });

    // 1. Strict startup-config check (its own process, its own exit).
    // A successful check passes both directories on to the server. Only
    // a failed check that still owns a live process delegates cleanup to exit.
    let cleanupOnExit = false;
    const preflight = this.#own(
      codexPreflightArgv(codexHome),
      dirs,
      env,
      () => {
        if (cleanupOnExit) this.#cleanup(dirs);
      },
    );
    if (!preflight) {
      this.#cleanup(dirs);
      return failure("endpoint-unavailable");
    }
    const output = new DiagnosticOutput(preflight);
    const complete = await this.#diagnosticComplete(preflight, output, session);
    if (!complete) {
      // Reclaim through the owned handle's own barrier. Without an exit event
      // the handle stays as the active, unconfirmed process (admission closed).
      if (preflight.exited) this.#cleanup(dirs);
      else cleanupOnExit = true;
      await preflight.stop();
      return failure(cancelled() ? "service-unavailable" : "scope-unverified");
    }
    const exit = preflight.exitCode;
    const projection =
      exit?.code === 0 && exit.signal === null
        ? projectStartupConfig(output.stdout(), {
            version: this.#component.version,
            sqliteHome: codexHome,
          })
        : ({ ok: false } as const);
    if (cancelled()) {
      this.#cleanup(dirs);
      return failure("service-unavailable");
    }
    if (!projection.ok) {
      this.#cleanup(dirs);
      return failure("scope-unverified");
    }

    // 2. Identities again between the two processes.
    if (!(await this.#unchanged(record)) || this.#active) {
      this.#cleanup(dirs);
      return failure(this.#active ? "service-unavailable" : "scope-unverified");
    }
    if (cancelled()) {
      this.#cleanup(dirs);
      return failure("service-unavailable");
    }

    // 3. The stdio server for this session. The exit and abort callbacks are
    // created before the helper exists, so they read it through a box.
    const box: { helper?: CodexHelper } = {};
    const onAbort = () => box.helper?.terminate("service-unavailable", false);
    const server = this.#own(codexServerArgv(codexHome), dirs, env, () => {
      session.removeEventListener("abort", onAbort);
      const current = box.helper;
      if (current && current.state !== "stopping") current.exitedUnexpectedly();
      if (current && this.#helper === current) this.#helper = undefined;
      this.#cleanup(dirs);
    });
    if (!server) {
      this.#cleanup(dirs);
      return failure("endpoint-unavailable");
    }
    const helper = new CodexHelper(
      server,
      session,
      scope,
      record,
      this.#timeouts,
      (reason) => {
        try {
          this.#lost?.(session, reason);
        } catch {
          // The listener belongs to the host; a throw cannot break the barrier.
        }
      },
    );
    box.helper = helper;
    this.#helper = helper;
    session.addEventListener("abort", onAbort, { once: true });
    if (server.exited) helper.exitedUnexpectedly();

    const initialized = await helper.request(
      buildInitializeFrame(this.#clientVersion),
      0,
      this.#timeouts.initialize,
    );
    if (!initialized.ok) {
      helper.terminate(initialized.reason, false);
      return failure(initialized.reason);
    }
    // The same stdout chunk may have sealed the helper after settling the
    // initialize promise. Preserve that cause and send no further frames.
    if (cancelled() || helper.state !== "starting") {
      helper.terminate("service-unavailable", false);
      return failure(helper.endReason ?? "service-unavailable");
    }
    if (
      !readInitializeResult(initialized.result, {
        codexHome,
        version: this.#component.version,
      })
    ) {
      helper.terminate("endpoint-unavailable", false);
      return failure("endpoint-unavailable");
    }
    helper.notify(buildInitializedFrame());
    if (helper.endReason) return failure(helper.endReason);
    helper.ready();
    return { ok: true, value: helper };
  }
}
