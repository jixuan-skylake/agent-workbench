/** Main owns one page utility for the entire app, across all windows, views
 * and grants. A page result and the lifetime of its process are separate:
 * resolving a failure must never release admission while the process lives.
 */
import { locateClaudeSdk } from "../catalog/claude-installation.js";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  readSourcePage,
  type BoundScope,
  type ProjectScope,
  type ScopedPage,
  type SourceInstance,
  type SourcePreparation,
} from "../catalog/catalog.js";
import {
  allowedClaudePage,
  allowedClaudeRoot,
} from "../catalog/claude-roots.js";
import {
  readCatalogFields,
  type CatalogFailureReason,
  type R,
  type Source,
} from "../shared/catalog.js";
import type { Result } from "../shared/contracts.js";
import { inspectDirectory, verifyDirectory } from "./directories.js";

interface PageUtility {
  postMessage(value: unknown): void;
  kill(): boolean;
  on(event: "message", listener: (value: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  on(event: "error", listener: () => void): unknown;
}

const workerReasons = [
  "sdk-unavailable",
  "endpoint-unavailable",
  "invalid-response",
  "source-error",
] as const;
const graceMs = 1_000;
const timeoutMs = 10_000;

function failure(reason: CatalogFailureReason): Result<never> {
  return {
    ok: false,
    error: {
      code: "SERVICE_UNAVAILABLE",
      message: "无法读取本页根会话。",
      reason,
    },
  };
}

/** ACK only a complete, bounded DTO. Validate descriptors and copy every
 * value before serializing: untrusted extra fields/getters are never visited.
 * Exact shape + capped row count/string lengths also bound serialization cost.
 */
function candidate(
  value: unknown,
  id: string,
  limit: number,
): Result<ScopedPage> | undefined {
  const failureFrame = readCatalogFields(value, ["id", "ok", "reason"]);
  if (failureFrame?.id === id && failureFrame.ok === false) {
    const reason = workerReasons.find((item) => item === failureFrame.reason);
    return reason ? failure(reason) : undefined;
  }
  const frame = readCatalogFields(value, [
    "id",
    "ok",
    "rawCount",
    "excluded",
    "rows",
  ]);
  if (!frame || frame.id !== id || frame.ok !== true) return;
  const page = readSourcePage(
    { rawCount: frame.rawCount, excluded: frame.excluded, rows: frame.rows },
    limit,
  );
  if (
    !page ||
    Buffer.byteLength(JSON.stringify({ id, ok: true, ...page })) > 64 * 1024
  )
    return;
  return { ok: true, value: page };
}

interface OwnedRead {
  /** Set only by an operation abort. A timeout, IPC error or Quit must not
   * be treated as an ordinary page replacement. */
  cancelledExit?: Promise<{ exitObserved: boolean }>;
  stop(reason: CatalogFailureReason): void;
  retryClose(): Promise<{ exitObserved: boolean }>;
}

export class ClaudeCatalogClient {
  #active?: OwnedRead;
  #closed = false;
  constructor(
    private readonly fork: (env: Record<string, string>) => PageUtility,
    private readonly home: () => string = homedir,
    private readonly environment: object = process.env,
    private readonly locateSdk: () => Promise<string | null> = () =>
      locateClaudeSdk(__dirname),
  ) {}

  /** Resolve the original default path afresh, including both effective
   * directory permissions. Presence of either override disqualifies the
   * source without reading its value or enumerating the parent environment.
   */
  async #profile(): Promise<SourceInstance | null> {
    if (
      Object.hasOwn(this.environment, "CLAUDE_CONFIG_DIR") ||
      Object.hasOwn(this.environment, "CLAUDE_CODE_PROJECT_DIR_NAME")
    )
      return null;
    const identity = await inspectDirectory(join(this.home(), ".claude"));
    if (!identity) return null;
    // SDK 0.3.334 normalizes its explicit config root to NFC. The first
    // inspection already stat/access-checked the original canonical spelling.
    // If the SDK changes it, prove the effective spelling reaches the same
    // readable/searchable directory before trusting the original binding.
    const sdkRoot = identity.canonicalPath.normalize("NFC");
    if (sdkRoot !== identity.canonicalPath) {
      const effective = await inspectDirectory(sdkRoot);
      if (
        !effective ||
        effective.device !== identity.device ||
        effective.inode !== identity.inode
      )
        return null;
    }
    return {
      configRoot: identity.canonicalPath,
      device: identity.device,
      inode: identity.inode,
    };
  }

  async prepareSource(
    project: ProjectScope,
    source: Source,
    signal: AbortSignal,
  ): R<SourcePreparation> {
    if (source !== "claude-code")
      return {
        ok: true,
        value: { available: false, reason: "not-integrated" },
      };
    if (this.#closed || signal.aborted) return failure("service-unavailable");
    const instance = allowedClaudeRoot(project.directoryIdentity.canonicalPath)
      ? await this.#profile()
      : null;
    if (this.#closed || signal.aborted) return failure("service-unavailable");
    if (instance && !(await this.locateSdk()))
      return {
        ok: true,
        value: { available: false, reason: "sdk-unavailable" },
      };
    return {
      ok: true,
      value: instance
        ? { available: true, sourceInstance: instance }
        : { available: false, reason: "scope-unverified" },
    };
  }

  async verifyScope(scope: BoundScope): Promise<CatalogFailureReason | null> {
    if (this.#closed) return "service-unavailable";
    if (
      scope.source !== "claude-code" ||
      scope.allowedRead !== "default-profile-project-roots" ||
      !allowedClaudeRoot(scope.directoryIdentity.canonicalPath)
    )
      return "scope-unverified";
    const [directory, profile, sdk] = await Promise.all([
      verifyDirectory(scope.directoryIdentity),
      this.#profile(),
      this.locateSdk(),
    ]);
    const expected = scope.sourceInstance;
    return directory &&
      profile &&
      profile.configRoot === expected.configRoot &&
      profile.device === expected.device &&
      profile.inode === expected.inode
      ? sdk
        ? null
        : "sdk-unavailable"
      : "scope-unverified";
  }

  async getClaudeRootPage(
    scope: BoundScope,
    offset: number,
    limit: number,
    signal: AbortSignal,
  ): R<ScopedPage> {
    if (!allowedClaudePage(offset, limit)) return failure("invalid-response");
    if (signal.aborted || this.#closed) return failure("transport-lost");
    const prior = this.#active;
    if (prior) {
      // The utility is app-wide. A current read may share an aborted child's
      // bounded exit wait, even across grants. It inherits no data or authority:
      // Catalog aborts its signal on grant/view changes, and we verify its own
      // binding below. Never kill a healthy child or restart an expired wait.
      if (!prior.cancelledExit) return failure("transport-lost");
      const { exitObserved } = await prior.cancelledExit;
      if (!exitObserved || signal.aborted || this.#closed || this.#active)
        return failure("transport-lost");
    }
    const reason = await this.verifyScope(scope);
    if (reason) return failure(reason);
    // Recheck after filesystem I/O. Two documents can simultaneously pass the
    // first guard but only one may fork. No await before installing the handle.
    if (signal.aborted || this.#closed || this.#active)
      return failure("transport-lost");
    const id = randomUUID();
    let child: PageUtility;
    try {
      child = this.fork({
        LANG: "C",
        CLAUDE_CONFIG_DIR: scope.sourceInstance.configRoot,
      });
    } catch {
      return failure("transport-lost");
    }
    const result = await this.#request(
      child,
      { id, root: scope.directoryIdentity.canonicalPath, offset, limit },
      signal,
    );
    if (!result.ok) return result;
    const after = await this.verifyScope(scope);
    if (signal.aborted || this.#closed) return failure("transport-lost");
    return after ? failure(after) : result;
  }

  #request(
    child: PageUtility,
    request: { id: string; root: string; offset: number; limit: number },
    signal: AbortSignal,
  ): R<ScopedPage> {
    const reply = Promise.withResolvers<Result<ScopedPage>>();
    const exit = Promise.withResolvers<void>();
    let observed = false;
    let stopped: CatalogFailureReason | undefined;
    let validated: Result<ScopedPage> | undefined;
    let ackSent = false;
    let cleanup: Promise<{ exitObserved: boolean }> | undefined;
    const terminate = async () => {
      try {
        child.kill();
      } catch {
        /* Only a real exit clears the global handle. */
      }
      const limit = Promise.withResolvers<void>();
      const timer = setTimeout(limit.resolve, graceMs);
      try {
        await Promise.race([exit.promise, limit.promise]);
      } finally {
        clearTimeout(timer);
      }
      return { exitObserved: observed };
    };
    const retryClose = () =>
      (cleanup ??= terminate().finally(() => {
        cleanup = undefined;
      }));
    const stop = (reason: CatalogFailureReason) => {
      if (observed || stopped) return;
      stopped = reason;
      validated = undefined;
      clearTimeout(deadline);
      clearTimeout(ackDeadline);
      signal.removeEventListener("abort", abort);
      // Stop publication before kill: Electron may report even a killed child
      // as exit=0. A bounded failure leaves the active handle in place.
      const closing = retryClose();
      void closing.then(() => reply.resolve(failure(reason)));
      return closing;
    };
    const abort = () => {
      const closing = stop("transport-lost");
      if (closing) owned.cancelledExit = closing;
    };
    const deadline = setTimeout(() => stop("timeout"), timeoutMs);
    let ackDeadline: NodeJS.Timeout | undefined;
    const owned: OwnedRead = { stop, retryClose };
    this.#active = owned;
    child.on("exit", (code) => {
      observed = true;
      clearTimeout(deadline);
      clearTimeout(ackDeadline);
      signal.removeEventListener("abort", abort);
      if (this.#active === owned) this.#active = undefined;
      exit.resolve();
      reply.resolve(
        !stopped &&
          !signal.aborted &&
          !this.#closed &&
          ackSent &&
          code === 0 &&
          validated
          ? validated
          : failure(stopped ?? "transport-lost"),
      );
    });
    child.on("error", () => stop("transport-lost"));
    child.on("message", (frame) => {
      if (stopped || observed) return;
      if (ackSent) return stop("invalid-response");
      try {
        validated = candidate(frame, request.id, request.limit);
      } catch {
        return stop("invalid-response");
      }
      if (!validated) return stop("invalid-response");
      try {
        child.postMessage({ id: request.id, finish: true });
        ackSent = true;
        ackDeadline = setTimeout(() => stop("timeout"), graceMs);
      } catch {
        stop("transport-lost");
      }
    });
    signal.addEventListener("abort", abort, { once: true });
    try {
      child.postMessage(request);
    } catch {
      stop("transport-lost");
    }
    return reply.promise;
  }

  /** Quit permanently closes admission, including calls awaiting metadata.
   * Another Quit retries the same owned handle if its prior wait timed out.
   */
  close(): Promise<{ exitObserved: boolean }> {
    this.#closed = true;
    const active = this.#active;
    if (!active) return Promise.resolve({ exitObserved: true });
    active.stop("service-unavailable");
    return active.retryClose();
  }
}

interface ClosableUtility {
  close(): Promise<{ exitObserved: boolean }>;
}
/** Keep the instance lock until both independently owned utilities have exited. */
export async function closeCatalogUtilities(
  db: ClosableUtility,
  catalog: ClosableUtility,
): Promise<{ exitObserved: boolean }> {
  const results = await Promise.allSettled([db.close(), catalog.close()]);
  return {
    exitObserved: results.every(
      (result) => result.status === "fulfilled" && result.value.exitObserved,
    ),
  };
}
