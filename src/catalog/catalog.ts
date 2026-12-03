/**
 * In-memory authorization and pagination for a document-owned project view.
 * Trusted ports resolve filesystem identity, obtain consent and read sanitized
 * metadata. The catalog has no process, storage, SDK or user-interface duties.
 *
 * Two read models share the same grant, generation and invalidation rules:
 * - Claude: offset pages from listPage; a short page ends the walk.
 * - Codex (only when the ports supply listCursorPage): an active lane then an
 *   archived lane, each continued solely by the vendor's opaque nextCursor.
 *   Short or empty pages with a cursor continue. Both lanes share one budget
 *   of 80 pages and 2000 units (raw rows plus reserved parent keys), enforced
 *   before each request and before any page is committed, so no published or
 *   retained state exceeds it. A repeated cursor is a protocol violation.
 *   Native thread ids stay in this service; rows carry random keys and parent
 *   references are mapped to (possibly reserved) keys.
 *   Each Codex snapshot is one read session with one stable AbortSignal that
 *   the port receives on every page. It is aborted when the session ends for
 *   any reason, even while no page is in flight (see listCursorPage). A port
 *   may react to that abort synchronously and re-enter the catalog, so every
 *   abort happens at a point where the catalog's own state is already
 *   consistent, and a page that is about to be published re-checks its
 *   identities after the abort returns.
 * A failure of one source clears only that source's grant.
 */
import { randomUUID } from "node:crypto";
import type { DirectoryIdentity } from "../main/directories.js";
import {
  CATALOG_SOURCES,
  catalogFailureReason,
  isCatalogUuid,
  readCatalogFields,
  validateCatalogTarget,
  validateCloseCatalog,
  validateOpenCatalog,
  validateReadCatalog,
  type Archived,
  type CatalogCoverage,
  type CatalogFailureReason,
  type CatalogInvalidation,
  type CatalogPage,
  type GrantCatalogOutcome,
  type OpenCatalogOutcome,
  type R,
  type RevokeCatalogOutcome,
  type Source,
  type SourceState,
  type UnavailableReason,
  type ClaudeCatalogRow,
  type CodexCatalogRow,
  isCatalogTimestamp,
} from "../shared/catalog.js";
import type { ErrorCode, Result } from "../shared/contracts.js";
import {
  isCodexCursor,
  type CodexPosition,
  type CodexProjectedThread,
} from "./codex-protocol.js";

const maxPages = 80;
const maxRawRows = 2_000;
const claude = "claude-code";
const codex = "codex";

export interface CatalogRootMatch {
  matched: boolean;
  count: 0 | 1;
}

export interface ProjectScope {
  readonly projectId: string;
  readonly directoryIdentity: Readonly<DirectoryIdentity>;
}

export interface SourceInstance {
  readonly configRoot: string;
  readonly device: string;
  readonly inode: string;
}

/**
 * Minimal, extensible identity of the Codex reader behind a grant. Only the
 * pinned bundled CLI helper exists today; a future official client would add
 * another kind rather than reuse this one. Discovery and launch are not here.
 */
export interface CodexReaderIdentity {
  readonly kind: "bundled-cli";
  readonly version: string;
}

export type SourcePreparation =
  | { available: false; reason: UnavailableReason }
  | {
      available: true;
      sourceInstance: SourceInstance;
      /** Required for Codex, ignored for Claude. */
      codexReader?: CodexReaderIdentity;
    };

export interface ClaudeBoundScope extends ProjectScope {
  readonly source: "claude-code";
  readonly sourceInstance: Readonly<SourceInstance>;
  readonly allowedRead: "default-profile-project-roots";
}

/** The local profile still has a configRoot/device/inode instance. The grant
 * covers only the indexed thread list of the exact bound directory. */
export interface CodexBoundScope extends ProjectScope {
  readonly source: "codex";
  readonly sourceInstance: Readonly<SourceInstance>;
  readonly codexReader: Readonly<CodexReaderIdentity>;
  readonly allowedRead: "codex-bundled-helper-indexed-thread-list";
}

export type BoundScope = ClaudeBoundScope | CodexBoundScope;

export interface ScopedRoot {
  uuid: string;
  updatedAt: string | null;
  archived: Archived;
}

export interface ScopedPage {
  rawCount: number;
  rows: ScopedRoot[];
  excluded: number;
}

/** A projected Codex row as the trusted port returns it (see codex-protocol). */
export type CodexScopedRow = CodexProjectedThread;

export interface CodexScopedPage {
  rawCount: number;
  rows: CodexScopedRow[];
  excluded: number;
  nextCursor: string | null;
}

export interface CatalogPorts {
  describeProject(projectId: string): R<ProjectScope>;
  prepareSource(
    project: ProjectScope,
    source: Source,
    signal: AbortSignal,
  ): R<SourcePreparation>;
  confirmRead(
    scope: BoundScope,
  ): Promise<"approved" | "cancelled" | "scope-unverified">;
  verifyScope(scope: BoundScope): Promise<CatalogFailureReason | null>;
  listPage(
    scope: ClaudeBoundScope,
    offset: number,
    limit: number,
    signal: AbortSignal,
  ): R<ScopedPage>;
  /**
   * Optional Codex reader. Without it Codex stays at its fixed unavailable
   * state and can never be granted. position is the lane and vendor cursor;
   * limit may be below the page size near the shared budget.
   *
   * signal is the read session's lifecycle signal, not a per-page one: every
   * page of one snapshot (a refresh and its continuations) receives the same
   * AbortSignal object, so a port may keep one reader for pages that share it
   * and must never reuse that reader for a different signal. It is aborted,
   * after publication authority is withdrawn, when the session ends: the walk
   * reaches its end or budget, a page fails, a new refresh replaces the
   * snapshot, the grant is revoked or capture-locked, the view is closed or
   * replaced, or the document owner is retired. This happens even when no page
   * is in flight, so the port must start stopping its reader on abort. A new
   * session always starts from the active lane with no vendor cursor.
   *
   * Abort listeners may synchronously revoke, capture-lock, refresh or close.
   * The catalog tolerates this: a replaced or cleared read never publishes
   * rows, never starts another read or verification, and never overwrites the
   * newer cleared state.
   */
  listCursorPage?(
    scope: CodexBoundScope,
    position: CodexPosition,
    limit: number,
    signal: AbortSignal,
  ): R<CodexScopedPage>;
  invalidate(owner: symbol, notice: CatalogInvalidation): void;
}

type Transition = {
  [Status in SourceState["status"]]: Pick<
    Extract<SourceState, { status: Status }>,
    "status" | "reason"
  >;
}[SourceState["status"]];

/** Codex-only walk state. Cleared with its snapshot on every new generation. */
interface CodexWalk {
  /** The read session's lifecycle. Aborted once when the session ends. */
  session: AbortController;
  /** Next position to request, or null after the archived lane ended. */
  next: CodexPosition | null;
  /** lane + cursor pairs already returned, to reject repeats and cycles. */
  seen: Set<string>;
  /** Keys handed out for parents that have not been loaded yet. */
  reserved: Map<string, string>;
  /** Accepted direct edges child -> parent, used to refuse cycles. */
  parents: Map<string, string>;
}

interface Snapshot {
  /** One entry per accepted root, never the provider's original API object. */
  rootKeys: Map<string, string>;
  issued: Set<string>;
  continuation: string | null;
  scannedPages: number;
  rawRows: number;
  codex?: CodexWalk;
}

interface PendingRead {
  token: string | null;
  controller: AbortController;
  result: R<CatalogPage>;
}

interface SourceRuntime {
  state: SourceState;
  revocations: number;
  preparing?: AbortController;
  scope?: BoundScope;
  snapshot?: Snapshot;
  pending?: PendingRead;
}

interface View {
  id: string;
  project: ProjectScope;
  sources: ReadonlyMap<Source, SourceRuntime>;
}

interface DocumentState {
  navigation: number;
  view?: View;
}

function success<T>(value: T): Result<T> {
  return { ok: true, value };
}

function failure(
  code: ErrorCode,
  message: string,
  reason?: string,
): Result<never> {
  return {
    ok: false,
    error: { code, message, ...(reason === undefined ? {} : { reason }) },
  };
}

const forbidden = () => failure("FORBIDDEN", "当前文档没有此会话目录授权。");
const stale = (reason: "stale-navigation" | "stale-page" | "stale-operation") =>
  failure("CONFLICT", "当前会话目录操作已过期。", reason);
const sourceError = () =>
  failure("SERVICE_UNAVAILABLE", "会话来源不可用。", "source-error");

/** Unclassified trusted-port failures can never escape as raw errors or paths. */
async function settle<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await operation();
  } catch {
    return fallback;
  }
}

function failedState(reason: CatalogFailureReason): Transition {
  switch (reason) {
    case "not-integrated":
    case "endpoint-unavailable":
    case "sdk-unavailable":
    case "scope-unverified":
      return { status: "unavailable", reason };
    case "capture-locked":
      return { status: "ungranted", reason };
    default:
      return { status: "interrupted", reason };
  }
}

function initialState(source: Source, codexReadable: boolean): SourceState {
  if (source === claude || (source === codex && codexReadable)) {
    return { source, status: "ungranted", reason: null, revision: 0 };
  }
  return {
    source,
    status: "unavailable",
    reason: source === "codex" ? "endpoint-unavailable" : "not-integrated",
    revision: 0,
  };
}

function snapshot(source: Source): Snapshot {
  return {
    rootKeys: new Map(),
    issued: new Set(),
    continuation: null,
    scannedPages: 0,
    rawRows: 0,
    ...(source === codex
      ? {
          codex: {
            session: new AbortController(),
            next: { lane: "active", cursor: null },
            seen: new Set(),
            reserved: new Map(),
            parents: new Map(),
          },
        }
      : {}),
  };
}

/**
 * Unpublish and clear a snapshot. Returns its Codex session controller, which
 * the caller must abort itself once its whole state change is committed. The
 * abort is not done here because a port's abort listener can re-enter the
 * catalog synchronously; aborting midway would let that callback observe (and
 * then have overwritten) a half-finished transition.
 */
function discardSnapshot(source: SourceRuntime): AbortController | undefined {
  // A cancelled operation may still await its port. Clear its old maps now,
  // including Codex reservations, so a late page cannot revive old keys.
  const previous = source.snapshot;
  source.snapshot = undefined;
  previous?.rootKeys.clear();
  previous?.issued.clear();
  previous?.codex?.seen.clear();
  previous?.codex?.reserved.clear();
  previous?.codex?.parents.clear();
  return previous?.codex?.session;
}

/**
 * Rows to request so that even the worst page fits the shared budget: every
 * row new and each with a new, unloaded parent costs two units. Near the limit
 * this asks for fewer rows instead of publishing past it; 0 means no request
 * can be made safely (one unit left cannot hold a row plus a possible parent).
 */
function codexRequestLimit(used: number, pageSize: number): number {
  const remaining = maxRawRows - used;
  return Math.max(0, Math.min(pageSize, Math.floor(remaining / 2)));
}

function changeState(source: SourceRuntime, change: Transition): void {
  source.state = {
    ...change,
    source: source.state.source,
    revision: source.state.revision + 1,
  };
}

function coverage(
  current?: Snapshot,
  pageRawCount = 0,
  pageExcludedCount = 0,
  pageDuplicateCount = 0,
): CatalogCoverage {
  return {
    pageRawCount,
    pageExcludedCount,
    pageDuplicateCount,
    totalScannedPages: current?.scannedPages ?? 0,
    totalScannedRawRows: current?.rawRows ?? 0,
    totalVisible: current?.rootKeys.size ?? 0,
  };
}

/** The worker client checks its envelope and byte budget. Copy this small
 * projection after enforcing exact fields, allowed scalars and balanced counts.
 */
export function readSourcePage(
  input: unknown,
  limit: number,
): ScopedPage | undefined {
  try {
    const page = readCatalogFields(input, ["rawCount", "rows", "excluded"]);
    if (!page) return;
    const { rawCount, rows: projected, excluded } = page;
    if (
      typeof rawCount !== "number" ||
      !Number.isSafeInteger(rawCount) ||
      rawCount < 0 ||
      rawCount > limit ||
      typeof excluded !== "number" ||
      !Number.isSafeInteger(excluded) ||
      excluded < 0 ||
      !Array.isArray(projected) ||
      projected.length + excluded !== rawCount ||
      Object.getPrototypeOf(projected) !== Array.prototype ||
      Reflect.ownKeys(projected).length !== projected.length + 1
    )
      return;

    const rows: ScopedRoot[] = [];
    for (let index = 0; index < projected.length; index++) {
      const entry = Object.getOwnPropertyDescriptor(projected, index);
      if (!entry?.enumerable || !Object.hasOwn(entry, "value")) return;
      const row = readCatalogFields(entry.value, [
        "uuid",
        "archived",
        "updatedAt",
      ]);
      if (!row) return;
      const { uuid, updatedAt, archived } = row;
      if (
        !isCatalogUuid(uuid) ||
        (archived !== "yes" && archived !== "no" && archived !== "unknown") ||
        (updatedAt !== null && !isCatalogTimestamp(updatedAt))
      )
        return;
      rows.push({ uuid, updatedAt, archived });
    }
    return { rawCount, rows, excluded };
  } catch {
    // A malformed direct port can throw from reflection. Publish no part of it.
  }
}

const codexRowShapes: ReadonlyArray<
  readonly [CodexScopedRow["kind"], CodexScopedRow["relation"], boolean]
> = [
  ["session", "none", false],
  ["fork", "forked-from", true],
  ["child", "parent", true],
  ["child", "parent-unknown", false],
  ["unknown", "parent-unknown", false],
];

/** Copy a Codex port page after enforcing exact fields, coherent relations,
 * balanced counts and a well-formed vendor cursor. Native ids stay internal. */
export function readCodexSourcePage(
  input: unknown,
  limit: number,
): CodexScopedPage | undefined {
  try {
    const page = readCatalogFields(input, [
      "rawCount",
      "rows",
      "excluded",
      "nextCursor",
    ]);
    if (!page) return;
    const { rawCount, rows: projected, excluded, nextCursor } = page;
    if (
      typeof rawCount !== "number" ||
      !Number.isSafeInteger(rawCount) ||
      rawCount < 0 ||
      rawCount > limit ||
      typeof excluded !== "number" ||
      !Number.isSafeInteger(excluded) ||
      excluded < 0 ||
      (nextCursor !== null && !isCodexCursor(nextCursor)) ||
      !Array.isArray(projected) ||
      projected.length + excluded !== rawCount ||
      Object.getPrototypeOf(projected) !== Array.prototype ||
      Reflect.ownKeys(projected).length !== projected.length + 1
    )
      return;

    const rows: CodexScopedRow[] = [];
    for (let index = 0; index < projected.length; index++) {
      const entry = Object.getOwnPropertyDescriptor(projected, index);
      if (!entry?.enumerable || !Object.hasOwn(entry, "value")) return;
      const row = readCatalogFields(entry.value, [
        "uuid",
        "updatedAt",
        "kind",
        "relation",
        "parentUuid",
      ]);
      if (!row) return;
      const { uuid, updatedAt, kind, relation, parentUuid } = row;
      if (
        !isCatalogUuid(uuid) ||
        !isCatalogTimestamp(updatedAt) ||
        (parentUuid !== null && !isCatalogUuid(parentUuid))
      )
        return;
      const shape = codexRowShapes.find(
        ([k, r, hasParent]) =>
          k === kind && r === relation && hasParent === (parentUuid !== null),
      );
      if (!shape) return;
      rows.push({
        uuid: uuid.toLowerCase(),
        updatedAt,
        kind: shape[0],
        relation: shape[1],
        parentUuid: parentUuid === null ? null : parentUuid.toLowerCase(),
      });
    }
    return { rawCount, rows, excluded, nextCursor };
  } catch {
    // A malformed direct port can throw from reflection. Publish no part of it.
  }
}

function isCodexReader(value: unknown): value is CodexReaderIdentity {
  const reader = readCatalogFields(value, ["kind", "version"]);
  return (
    reader?.kind === "bundled-cli" &&
    typeof reader.version === "string" &&
    /^[!-~]{1,64}$/.test(reader.version)
  );
}

/** True if adding child -> parent would close a cycle among accepted edges.
 * parentOf covers committed edges and the edges planned for the current page. */
function closesCycle(
  parentOf: (id: string) => string | undefined,
  edges: number,
  child: string,
  parent: string,
): boolean {
  let current: string | undefined = parent;
  // Each accepted edge is visited at most once; the edge set is acyclic by
  // construction, so the walk ends within edges + 1 steps.
  for (let steps = 0; current !== undefined && steps <= edges; steps++) {
    if (current === child) return true;
    current = parentOf(current);
  }
  return false;
}

export class Catalog {
  readonly #documents = new Map<symbol, DocumentState>();
  readonly #pageSize: 1 | 25;
  /** Fixed at construction: Codex is grantable only with a cursor port. */
  readonly #codexReadable: boolean;

  constructor(
    private readonly ports: CatalogPorts,
    { pageSize = 25 }: { pageSize?: 1 | 25 } = {},
  ) {
    if (pageSize !== 1 && pageSize !== 25) {
      throw new RangeError("Catalog pages must contain 25 rows (1 in tests).");
    }
    this.#pageSize = pageSize;
    this.#codexReadable = typeof ports.listCursorPage === "function";
  }

  /** Advance the document navigation waterline before resolving any project. */
  async open(
    owner: symbol,
    n: number,
    projectId: string,
  ): R<OpenCatalogOutcome> {
    const input = validateOpenCatalog({ n, projectId });
    if (!input.ok) return input;
    const { n: navigation, projectId: requestedId } = input.value;
    const current = this.#navigate(owner, navigation);
    if (!current.ok) return current;

    const described = await settle<Result<ProjectScope>>(
      () => this.ports.describeProject(requestedId),
      failure("SERVICE_UNAVAILABLE", "项目服务暂不可用。"),
    );
    if (this.#documents.get(owner) !== current.value) return forbidden();
    if (current.value.navigation !== navigation)
      return stale("stale-navigation");
    if (!described.ok && described.error.code === "NOT_FOUND") {
      return failure("NOT_FOUND", "找不到当前项目。");
    }
    if (!described.ok && described.error.code === "DIRECTORY_UNAVAILABLE") {
      // Classify the trusted directory failure with a fixed public message.
      // The port may have details about the local path which stay private.
      return failure(
        "DIRECTORY_UNAVAILABLE",
        "项目文件夹不可用，无法打开会话目录。",
      );
    }
    if (!described.ok || described.value.projectId !== requestedId) {
      return failure("SERVICE_UNAVAILABLE", "项目服务暂不可用。");
    }

    const project: ProjectScope = Object.freeze({
      projectId: requestedId,
      directoryIdentity: Object.freeze({
        ...described.value.directoryIdentity,
      }),
    });
    const view: View = {
      id: randomUUID(),
      project,
      sources: new Map(
        CATALOG_SOURCES.map((source) => [
          source,
          {
            state: initialState(source, this.#codexReadable),
            revocations: 0,
          },
        ]),
      ),
    };
    current.value.view = view;
    return success({
      viewId: view.id,
      sources: [...view.sources.values()].map(({ state }) => ({ ...state })),
    });
  }

  /** Close without resetting n, so delayed navigation cannot reopen this view. */
  async close(owner: symbol, n: number): R<null> {
    const input = validateCloseCatalog({ n });
    if (!input.ok) return input;
    const result = this.#navigate(owner, input.value.n);
    return result.ok ? success(null) : result;
  }

  /** The document owner is retired by main. Any pending work becomes ineligible. */
  dropOwner(owner: symbol): void {
    const view = this.#documents.get(owner)?.view;
    this.#documents.delete(owner);
    this.#retireView(view);
  }

  /** A trusted scope, service or capture change clears this source immediately. */
  invalidateSource(
    owner: symbol,
    source: Source,
    reason: CatalogFailureReason,
  ): void {
    const view = this.#documents.get(owner)?.view;
    const runtime = view?.sources.get(source);
    if (view && runtime)
      this.#clear(
        owner,
        view,
        runtime,
        failedState(catalogFailureReason(reason)),
      );
  }

  /**
   * Trusted host only (never IPC): the Codex reader for one read session was
   * lost while idle (unexpected exit, configWarning, idle or lifetime
   * timeout). Clear the Codex grant only if that exact session is the current
   * snapshot's live session, so a late callback from an older session can
   * never clear a newer grant. A session that already ended normally (its
   * signal is aborted) is ignored. Returns whether a grant was cleared.
   */
  invalidateCodexSession(
    owner: symbol,
    session: AbortSignal,
    reason: CatalogFailureReason,
  ): boolean {
    const view = this.#documents.get(owner)?.view;
    const runtime = view?.sources.get(codex);
    if (
      !view ||
      !runtime?.scope ||
      session.aborted ||
      runtime.snapshot?.codex?.session.signal !== session
    )
      return false;
    this.#clear(
      owner,
      view,
      runtime,
      failedState(catalogFailureReason(reason)),
    );
    return true;
  }

  /** Each preparation controller represents one grant attempt. It is checked
   * after every port call and never grants authority from a delayed dialog.
   */
  async grant(owner: symbol, target: unknown): R<GrantCatalogOutcome> {
    const input = validateCatalogTarget(target);
    if (!input.ok) return input;
    const view = this.#view(owner, input.value.viewId);
    const runtime = view?.sources.get(input.value.source);
    if (!view || !runtime) return forbidden();
    const source = input.value.source;
    if (!this.#grantable(source) || runtime.scope) {
      return success({
        granted: runtime.scope !== undefined,
        state: { ...runtime.state },
      });
    }

    const previous = runtime.preparing;
    const preparation = new AbortController();
    const revocations = runtime.revocations;
    runtime.preparing = preparation;
    previous?.abort();
    const obsolete = () => {
      if (
        this.#documents.get(owner)?.view !== view ||
        runtime.revocations !== revocations
      ) {
        return forbidden();
      }
      if (runtime.preparing !== preparation || preparation.signal.aborted) {
        return stale("stale-operation");
      }
    };
    const finish = (reason?: CatalogFailureReason) => {
      runtime.preparing = undefined;
      if (reason) {
        const change = failedState(reason);
        if (
          runtime.state.status !== change.status ||
          runtime.state.reason !== change.reason
        ) {
          changeState(runtime, change);
        }
      }
      return success({
        granted: runtime.scope !== undefined,
        state: { ...runtime.state },
      });
    };

    let abandoned = obsolete();
    if (abandoned) return abandoned;
    const prepared = await settle<Result<SourcePreparation>>(
      () => this.ports.prepareSource(view.project, source, preparation.signal),
      sourceError(),
    );
    abandoned = obsolete();
    if (abandoned) return abandoned;
    if (!prepared.ok)
      return finish(catalogFailureReason(prepared.error.reason));
    if (!prepared.value.available)
      return finish(catalogFailureReason(prepared.value.reason));

    let scope: BoundScope;
    if (source === codex) {
      // A Codex grant names the reader it was prepared for. Without a
      // recognized identity the endpoint is unproven and no dialog is shown.
      const reader: unknown = prepared.value.codexReader;
      if (!isCodexReader(reader)) return finish("endpoint-unavailable");
      scope = Object.freeze({
        ...view.project,
        source: codex,
        sourceInstance: Object.freeze({ ...prepared.value.sourceInstance }),
        codexReader: Object.freeze({
          kind: reader.kind,
          version: reader.version,
        }),
        allowedRead: "codex-bundled-helper-indexed-thread-list",
      });
    } else {
      scope = Object.freeze({
        ...view.project,
        source: claude,
        sourceInstance: Object.freeze({ ...prepared.value.sourceInstance }),
        allowedRead: "default-profile-project-roots",
      });
    }
    const before = await this.#verify(scope);
    abandoned = obsolete();
    if (abandoned) return abandoned;
    if (before) return finish(before);

    const choice = await settle<
      "approved" | "cancelled" | "scope-unverified" | "source-error"
    >(() => this.ports.confirmRead(scope), "source-error");
    abandoned = obsolete();
    if (abandoned) return abandoned;
    const after = await this.#verify(scope);
    abandoned = obsolete();
    if (abandoned) return abandoned;
    if (choice === "cancelled") return finish();
    if (after) return finish(after);
    if (choice !== "approved") return finish(catalogFailureReason(choice));

    // A freshly installed immutable scope is the identity of this grant epoch.
    runtime.scope = scope;
    changeState(runtime, { status: "idle", reason: null });
    return finish();
  }

  /** Revoke without requiring a current grant. Old reads and confirms are sealed. */
  async revoke(owner: symbol, target: unknown): R<RevokeCatalogOutcome> {
    const input = validateCatalogTarget(target);
    if (!input.ok) return input;
    const view = this.#view(owner, input.value.viewId);
    const runtime = view?.sources.get(input.value.source);
    if (!view || !runtime) return forbidden();
    const state = this.#grantable(input.value.source)
      ? this.#clear(owner, view, runtime, {
          status: "ungranted",
          reason: null,
        })
      : { ...runtime.state };
    return success({ state });
  }

  /** Read a fresh snapshot or consume a cursor issued within the current grant.
   * Reads share a promise only while the same request is still in flight.
   */
  async read(owner: symbol, input: unknown): R<CatalogPage> {
    const parsed = validateReadCatalog(input);
    if (!parsed.ok) return parsed;
    const target = parsed.value;
    const view = this.#view(owner, target.viewId);
    const runtime = view?.sources.get(target.source);
    if (!view || !runtime?.scope) return forbidden();
    const token = target.mode === "next" ? target.continuation : null;
    const previous = runtime.pending;
    if (previous?.token === token) return previous.result;

    let current = runtime.snapshot;
    let replaced: AbortController | undefined;
    if (token === null) {
      replaced = discardSnapshot(runtime);
      current = snapshot(target.source);
      runtime.snapshot = current;
    } else {
      if (!current?.issued.has(token)) return forbidden();
      if (current.continuation !== token) return stale("stale-page");
      current.continuation = null;
    }

    // Captured before any port callback can run (see the abort below).
    const scope = runtime.scope;
    const controller = new AbortController();
    const operation: PendingRead = {
      token,
      controller,
      // Defer the first port call until the pending identity is published.
      result: Promise.resolve().then(() =>
        this.#fetchPage(owner, view, runtime, scope, current, operation),
      ),
    };
    runtime.pending = operation;
    changeState(runtime, { status: "reading", reason: null });
    previous?.controller.abort();
    // Commit point: the new snapshot, pending operation and reading state are
    // all published before the replaced Codex session is told to stop. If its
    // listener synchronously revokes, capture-locks or retires the view, that
    // clears this new operation too; #fetchPage's first identity check then
    // refuses it before any verification or port read, and the cleared state
    // set by the callback stays the latest one.
    replaced?.abort();
    return operation.result;
  }

  /** The trusted host can compare one UUID against a completed publication.
   * The map is populated only after post-read verification. This synchronous
   * lookup never touches the source or measures the total size of the page.
   *
   * Claude and (P3 R1, for the G3 exact-identity check) Codex are answered
   * from the same rootKeys map of the current settled snapshot. For Codex it
   * holds only threads published as rows; a parent key merely reserved for a
   * later page lives in the walk state and never matches. Only a boolean and
   * a 0/1 count leave this method: no key, row or vendor id. Callers are the
   * main-only test hook behind the existing unpackaged/test/userData gate.
   */
  matchPublishedRoot(
    owner: symbol,
    viewId: unknown,
    source: unknown,
    expectedUuid: unknown,
  ): CatalogRootMatch {
    if (
      (source !== claude && source !== codex) ||
      !isCatalogUuid(viewId) ||
      !isCatalogUuid(expectedUuid)
    )
      return { matched: false, count: 0 };
    const runtime = this.#view(owner, viewId.toLowerCase())?.sources.get(
      source,
    );
    const matched =
      !!runtime?.scope &&
      !runtime.pending &&
      runtime.state.status === "partial" &&
      runtime.snapshot?.rootKeys.has(expectedUuid.toLowerCase()) === true;
    return { matched, count: matched ? 1 : 0 };
  }

  /** Claude is always grantable; Codex only with a cursor port; others never. */
  #grantable(source: Source): boolean {
    return source === claude || (source === codex && this.#codexReadable);
  }

  #view(owner: symbol, id: string): View | undefined {
    const view = this.#documents.get(owner)?.view;
    return view?.id === id ? view : undefined;
  }

  #navigate(owner: symbol, n: number): Result<DocumentState> {
    let current = this.#documents.get(owner);
    if (!current) {
      current = { navigation: n };
      this.#documents.set(owner, current);
    } else if (n <= current.navigation) {
      return stale("stale-navigation");
    }
    const previous = current.view;
    current.navigation = n;
    current.view = undefined;
    this.#retireView(previous);
    return success(current);
  }

  #retireView(view?: View): void {
    if (!view) return;
    const sessions: AbortController[] = [];
    for (const source of view.sources.values()) {
      const session = discardSnapshot(source);
      if (session) sessions.push(session);
      source.preparing?.abort();
      source.pending?.controller.abort();
    }
    // The view is already detached by the caller; tell its Codex sessions to
    // stop only after every source of the view has been retired.
    for (const session of sessions) session.abort();
  }

  #clear(
    owner: symbol,
    view: View,
    runtime: SourceRuntime,
    change: Transition,
  ): SourceState {
    const { pending, preparing, state } = runtime;
    const notify =
      runtime.scope !== undefined ||
      state.status !== change.status ||
      state.reason !== change.reason;
    runtime.scope = undefined;
    runtime.revocations++;
    runtime.preparing = undefined;
    runtime.pending = undefined;
    const session = discardSnapshot(runtime);
    if (notify) changeState(runtime, change);
    const cleared = { ...runtime.state };
    // Unpublish authority before cancelling any trusted port or notifying main.
    preparing?.abort();
    pending?.controller.abort();
    if (notify) {
      try {
        this.ports.invalidate(owner, {
          viewId: view.id,
          source: state.source,
          state: { ...cleared },
        });
      } catch {
        // Notification delivery is independent of the committed invalidation.
        // A failed window send must preserve the cleared state and safe reply.
      }
    }
    // The Codex session is told last, after authority is withdrawn and this
    // change is published, so a synchronous listener sees a fully cleared
    // source and any change it makes is ordered after this one. Return the
    // state as it is now, which includes such a later change.
    session?.abort();
    return { ...runtime.state };
  }

  #verify(scope: BoundScope): Promise<CatalogFailureReason | null> {
    return settle<CatalogFailureReason | null>(
      () => this.ports.verifyScope(scope),
      "source-error",
    );
  }

  async #fetchPage(
    owner: symbol,
    view: View,
    runtime: SourceRuntime,
    scope: BoundScope,
    current: Snapshot,
    operation: PendingRead,
  ): R<CatalogPage> {
    // Object identities represent the view, grant and refresh generations.
    // Check after each await, after any synchronous port callback (the Codex
    // final-page abort) and immediately before exposing a page.
    const obsolete = () => {
      if (
        this.#documents.get(owner)?.view !== view ||
        runtime.scope !== scope
      ) {
        return forbidden();
      }
      if (
        runtime.snapshot !== current ||
        runtime.pending !== operation ||
        operation.controller.signal.aborted
      ) {
        return stale("stale-operation");
      }
    };
    const interrupted = (reason: CatalogFailureReason): Result<CatalogPage> =>
      success({
        viewId: view.id,
        state: this.#clear(
          owner,
          view,
          runtime,
          failedState(catalogFailureReason(reason)),
        ),
        rows: [],
        observedAt: null,
        continuation: null,
        coverage: coverage(),
      });

    let abandoned = obsolete();
    if (abandoned) return abandoned;
    const before = await this.#verify(scope);
    abandoned = obsolete();
    if (abandoned) return abandoned;
    if (before) return interrupted(before);
    if (scope.source === codex)
      return this.#fetchCodexPage(
        view,
        runtime,
        scope,
        current,
        operation,
        obsolete,
        interrupted,
      );

    // Only raw source rows advance offset, even if nothing becomes visible.
    const result = await settle<Result<ScopedPage>>(
      () =>
        this.ports.listPage(
          scope,
          current.rawRows,
          this.#pageSize,
          operation.controller.signal,
        ),
      sourceError(),
    );
    abandoned = obsolete();
    if (abandoned) return abandoned;
    const after = await this.#verify(scope);
    abandoned = obsolete();
    if (abandoned) return abandoned;
    if (after) return interrupted(after);
    if (!result.ok)
      return interrupted(catalogFailureReason(result.error.reason));
    const page = readSourcePage(result.value, this.#pageSize);
    if (!page) return interrupted("invalid-response");

    // Check for overlap before adding this page's UUIDs. A duplicate within
    // the current page affects coverage without indicating a cross-page change.
    const overlapsEarlierPage = page.rows.some(({ uuid }) =>
      current.rootKeys.has(uuid.toLowerCase()),
    );
    const rows: ClaudeCatalogRow[] = [];
    for (const row of page.rows) {
      const uuid = row.uuid.toLowerCase();
      if (current.rootKeys.has(uuid)) continue;
      const key = randomUUID();
      current.rootKeys.set(uuid, key);
      rows.push({
        key,
        displayLabel: `${uuid.slice(0, 8)} · ${current.rootKeys.size}`,
        updatedAt: row.updatedAt,
        archived: row.archived,
      });
    }
    current.scannedPages++;
    current.rawRows += page.rawCount;
    const duplicate = page.rows.length - rows.length;
    const budget =
      current.scannedPages >= maxPages || current.rawRows >= maxRawRows;
    if (!budget && page.rawCount === this.#pageSize) {
      current.continuation = randomUUID();
      current.issued.add(current.continuation);
    }
    runtime.pending = undefined;
    changeState(runtime, {
      status: "partial",
      reason: budget
        ? "budget"
        : overlapsEarlierPage
          ? "changed-while-paging"
          : "partial-coverage",
    });

    return success({
      viewId: view.id,
      state: { ...runtime.state },
      rows,
      observedAt: new Date().toISOString(),
      continuation: current.continuation,
      coverage: coverage(current, page.rawCount, page.excluded, duplicate),
    });
  }
  /**
   * Codex page: request the walk's current position, then continue only from
   * the vendor's nextCursor. A null cursor ends the active lane (switch to the
   * archived lane from no cursor) or the whole walk. A repeated lane/cursor
   * pair is a violation and ends this grant without publishing the page.
   *
   * Budget: the request is bounded so the worst possible page still fits
   * (codexRequestLimit), and the page is first planned against overlay maps
   * without touching the snapshot. Its net change (raw rows, plus new parent
   * reservations, minus reservations its rows consume) is checked before the
   * plan is committed, so no state ever holds more than 2000 units.
   *
   * Session: every page of this snapshot passes the same session signal. When
   * no continuation will be issued (end or budget) the session is aborted
   * before the plan is committed, while this read is still the published
   * pending operation, and every identity is re-checked after the abort
   * returns: a listener that synchronously revoked, capture-locked, refreshed
   * or retired the view has cleared or replaced this read, so nothing from the
   * page is committed or returned. Failures abort the session in #clear.
   */
  async #fetchCodexPage(
    view: View,
    runtime: SourceRuntime,
    scope: CodexBoundScope,
    current: Snapshot,
    operation: PendingRead,
    obsolete: () => Result<never> | undefined,
    interrupted: (reason: CatalogFailureReason) => Result<CatalogPage>,
  ): R<CatalogPage> {
    const walk = current.codex;
    const position = walk?.next;
    const listCursorPage = this.ports.listCursorPage?.bind(this.ports);
    if (!walk || !position || !listCursorPage)
      return interrupted("source-error");
    // A continuation is only issued while a safe request remains and a
    // refresh starts at the full budget, so this guard is never reached.
    const limit = codexRequestLimit(
      current.rawRows + walk.reserved.size,
      this.#pageSize,
    );
    if (limit < 1) return interrupted("source-error");

    const result = await settle<Result<CodexScopedPage>>(
      () => listCursorPage(scope, position, limit, walk.session.signal),
      sourceError(),
    );
    let abandoned = obsolete();
    if (abandoned) return abandoned;
    const after = await this.#verify(scope);
    abandoned = obsolete();
    if (abandoned) return abandoned;
    if (after) return interrupted(after);
    if (!result.ok)
      return interrupted(catalogFailureReason(result.error.reason));
    // Checked against the bounded limit: a larger page is a violation.
    const page = readCodexSourcePage(result.value, limit);
    if (!page) return interrupted("invalid-response");

    // The vendor cursor alone decides continuation; page length never does.
    let next: CodexPosition | null;
    const seenKey =
      page.nextCursor === null ? null : `${position.lane}\n${page.nextCursor}`;
    if (page.nextCursor === null) {
      next =
        position.lane === "active" ? { lane: "archived", cursor: null } : null;
    } else {
      if (
        page.nextCursor === position.cursor ||
        (seenKey !== null && walk.seen.has(seenKey))
      )
        return interrupted("invalid-response");
      next = { lane: position.lane, cursor: page.nextCursor };
    }

    // Plan the page without mutating the snapshot.
    const planned = new Map<string, string>(); // new row id -> key
    const newReserved = new Map<string, string>(); // parent id -> key
    const consumed = new Set<string>(); // earlier reservations now loaded
    const newParents = new Map<string, string>(); // child -> parent
    const loadedKey = (id: string) =>
      current.rootKeys.get(id) ?? planned.get(id);
    const reservedKey = (id: string) =>
      (consumed.has(id) ? undefined : walk.reserved.get(id)) ??
      newReserved.get(id);
    const parentOf = (id: string) => walk.parents.get(id) ?? newParents.get(id);

    const overlapsEarlierPage = page.rows.some(({ uuid }) =>
      current.rootKeys.has(uuid),
    );
    const archived = position.lane === "archived" ? "yes" : "no";
    const rows: CodexCatalogRow[] = [];
    for (const row of page.rows) {
      const { uuid } = row;
      if (loadedKey(uuid) !== undefined) continue;
      // A parent that arrives after its child keeps the key reserved for it.
      let key = reservedKey(uuid);
      if (key === undefined) key = randomUUID();
      else if (newReserved.has(uuid)) newReserved.delete(uuid);
      else consumed.add(uuid);
      planned.set(uuid, key);

      let { kind, relation } = row;
      let parentKey: string | null = null;
      const parent = row.parentUuid;
      if (parent !== null) {
        const edges = walk.parents.size + newParents.size;
        if (parent === uuid || closesCycle(parentOf, edges, uuid, parent)) {
          // Self reference or a cycle is not a proven tree edge.
          kind = "unknown";
          relation = "parent-unknown";
        } else {
          parentKey = loadedKey(parent) ?? reservedKey(parent) ?? null;
          if (parentKey === null) {
            parentKey = randomUUID();
            newReserved.set(parent, parentKey);
          }
          newParents.set(uuid, parent);
        }
      }
      rows.push({
        key,
        displayLabel: `${uuid.slice(0, 8)} · ${current.rootKeys.size + planned.size}`,
        updatedAt: row.updatedAt,
        archived,
        kind,
        relation,
        parentKey,
      });
    }

    // Net-change check before commit. Unreachable under the bounded request
    // (each raw row adds at most one reservation), kept as a fail-closed guard.
    const units =
      current.rawRows +
      page.rawCount +
      walk.reserved.size -
      consumed.size +
      newReserved.size;
    if (units > maxRawRows) return interrupted("invalid-response");

    // Another page is allowed only if a lane remains, pages remain, and a
    // request of at least one row still fits after this page. Short or empty
    // pages with a cursor continue; only the vendor's null ends a lane.
    const more =
      next !== null &&
      current.scannedPages + 1 < maxPages &&
      codexRequestLimit(units, this.#pageSize) >= 1;
    if (!more) {
      // Final page of this session: let the port stop its reader now rather
      // than wait for an idle timeout, then re-check before committing.
      walk.session.abort();
      abandoned = obsolete();
      if (abandoned) return abandoned;
    }

    // Commit the plan. Nothing below can run port code.
    for (const [id, key] of planned) current.rootKeys.set(id, key);
    for (const id of consumed) walk.reserved.delete(id);
    for (const [id, key] of newReserved) walk.reserved.set(id, key);
    for (const [id, parent] of newParents) walk.parents.set(id, parent);
    if (seenKey !== null) walk.seen.add(seenKey);
    current.scannedPages++;
    current.rawRows += page.rawCount;
    walk.next = next;

    const duplicate = page.rows.length - rows.length;
    const budget = next !== null && !more;
    if (more) {
      current.continuation = randomUUID();
      current.issued.add(current.continuation);
    }
    runtime.pending = undefined;
    changeState(runtime, {
      status: "partial",
      // The public reason table has no index-end entry yet; the end of both
      // lanes is reported as partial coverage with no continuation.
      reason: budget
        ? "budget"
        : overlapsEarlierPage
          ? "changed-while-paging"
          : "partial-coverage",
    });

    return success({
      viewId: view.id,
      state: { ...runtime.state },
      rows,
      observedAt: new Date().toISOString(),
      continuation: current.continuation,
      coverage: coverage(current, page.rawCount, page.excluded, duplicate),
    });
  }
}
