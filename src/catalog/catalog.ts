/**
 * In-memory authorization and pagination for a document-owned project view.
 * Trusted ports resolve filesystem identity, obtain consent and read sanitized
 * metadata. The catalog has no process, storage, SDK or user-interface duties.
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
  type CatalogRow,
  type GrantCatalogOutcome,
  type OpenCatalogOutcome,
  type R,
  type RevokeCatalogOutcome,
  type Source,
  type SourceState,
  type UnavailableReason,
} from "../shared/catalog.js";
import type { ErrorCode, Result } from "../shared/contracts.js";

const maxPages = 80;
const maxRawRows = 2_000;
const claude = "claude-code";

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

export type SourcePreparation =
  | { available: false; reason: UnavailableReason }
  | { available: true; sourceInstance: SourceInstance };

export interface BoundScope extends ProjectScope {
  readonly source: "claude-code";
  readonly sourceInstance: Readonly<SourceInstance>;
  readonly allowedRead: "default-profile-project-roots";
}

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
    scope: BoundScope,
    offset: number,
    limit: number,
    signal: AbortSignal,
  ): R<ScopedPage>;
  invalidate(owner: symbol, notice: CatalogInvalidation): void;
}

type Transition = {
  [Status in SourceState["status"]]: Pick<
    Extract<SourceState, { status: Status }>,
    "status" | "reason"
  >;
}[SourceState["status"]];

interface Snapshot {
  /** One entry per accepted root, never the provider's original API object. */
  rootKeys: Map<string, string>;
  issued: Set<string>;
  continuation: string | null;
  scannedPages: number;
  rawRows: number;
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

function initialState(source: Source): SourceState {
  if (source === claude) {
    return { source, status: "ungranted", reason: null, revision: 0 };
  }
  return {
    source,
    status: "unavailable",
    reason: source === "codex" ? "endpoint-unavailable" : "not-integrated",
    revision: 0,
  };
}

function snapshot(): Snapshot {
  return {
    rootKeys: new Map(),
    issued: new Set(),
    continuation: null,
    scannedPages: 0,
    rawRows: 0,
  };
}

function discardSnapshot(source: SourceRuntime): void {
  // A cancelled operation may still await its port. Clear its old maps now.
  source.snapshot?.rootKeys.clear();
  source.snapshot?.issued.clear();
  source.snapshot = undefined;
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

function isCatalogTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 27 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

export class Catalog {
  readonly #documents = new Map<symbol, DocumentState>();
  readonly #pageSize: 1 | 25;

  constructor(
    private readonly ports: CatalogPorts,
    { pageSize = 25 }: { pageSize?: 1 | 25 } = {},
  ) {
    if (pageSize !== 1 && pageSize !== 25) {
      throw new RangeError("Catalog pages must contain 25 rows (1 in tests).");
    }
    this.#pageSize = pageSize;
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
          { state: initialState(source), revocations: 0 },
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

  /** Each preparation controller represents one grant attempt. It is checked
   * after every port call and never grants authority from a delayed dialog.
   */
  async grant(owner: symbol, target: unknown): R<GrantCatalogOutcome> {
    const input = validateCatalogTarget(target);
    if (!input.ok) return input;
    const view = this.#view(owner, input.value.viewId);
    const runtime = view?.sources.get(input.value.source);
    if (!view || !runtime) return forbidden();
    if (input.value.source !== claude || runtime.scope) {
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
      () => this.ports.prepareSource(view.project, claude, preparation.signal),
      sourceError(),
    );
    abandoned = obsolete();
    if (abandoned) return abandoned;
    if (!prepared.ok)
      return finish(catalogFailureReason(prepared.error.reason));
    if (!prepared.value.available)
      return finish(catalogFailureReason(prepared.value.reason));

    const scope: BoundScope = Object.freeze({
      ...view.project,
      source: claude,
      sourceInstance: Object.freeze({ ...prepared.value.sourceInstance }),
      allowedRead: "default-profile-project-roots",
    });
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
    const state =
      input.value.source === claude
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
    if (token === null) {
      discardSnapshot(runtime);
      current = snapshot();
      runtime.snapshot = current;
    } else {
      if (!current?.issued.has(token)) return forbidden();
      if (current.continuation !== token) return stale("stale-page");
      current.continuation = null;
    }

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
    return operation.result;
  }

  /** The trusted host can compare one UUID against a completed publication.
   * The map is populated only after post-read verification. This synchronous
   * lookup never touches the source or measures the total size of the page.
   */
  matchPublishedRoot(
    owner: symbol,
    viewId: unknown,
    source: unknown,
    expectedUuid: unknown,
  ): CatalogRootMatch {
    if (
      source !== claude ||
      !isCatalogUuid(viewId) ||
      !isCatalogUuid(expectedUuid)
    )
      return { matched: false, count: 0 };
    const runtime = this.#view(owner, viewId.toLowerCase())?.sources.get(
      claude,
    );
    const matched =
      !!runtime?.scope &&
      !runtime.pending &&
      runtime.state.status === "partial" &&
      runtime.snapshot?.rootKeys.has(expectedUuid.toLowerCase()) === true;
    return { matched, count: matched ? 1 : 0 };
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
    for (const source of view.sources.values()) {
      discardSnapshot(source);
      source.preparing?.abort();
      source.pending?.controller.abort();
    }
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
    discardSnapshot(runtime);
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
    return cleared;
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
    // Check after each await and immediately before exposing a page.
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
    const rows: CatalogRow[] = [];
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
}
