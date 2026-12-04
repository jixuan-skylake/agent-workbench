/**
 * Read-only project catalog. Each source has a local intent fence and accepts
 * only current view data with a newer trusted revision. The catalog never
 * receives project paths, changes membership or chooses a message recipient.
 *
 * Codex rows (P3) additionally show the native-evidence kind and relation the
 * trusted service verified. A parent is shown as locatable only when that
 * exact opaque key is a loaded row of the same list; otherwise the row says
 * the parent is not loaded or unknown. Nothing is guessed from labels, times
 * or order, and run state is always unknown. Codex wording distinguishes the
 * end of one bounded index query from budget, paging changes, an unverified
 * component and a lost connection, and never claims the whole history.
 */
import { useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import {
  CATALOG_SOURCES,
  type Archived,
  type CatalogAPI,
  type CatalogInvalidation,
  type CatalogPage,
  type CatalogRow,
  type CodexCatalogRow,
  type CodexRowKind,
  type OpenCatalogOutcome,
  type Source,
  type SourceState,
} from "../../shared/catalog.js";
import type { WorkbenchError } from "../../shared/contracts.js";

type Operation = "grant" | "revoke" | "refresh" | "next";
type Observation = {
  state: SourceState;
  intent: number;
  pendingGrantIntent: number | null;
  authorized: boolean;
  operation: Operation | null;
  rows: CatalogRow[];
  coverage: CatalogPage["coverage"] | null;
  observedAt: string | null;
  continuation: string | null;
  selected: string | null;
  /** A loaded parent of this source that a locate found hidden by the
   * filter. Part of the observation, so it is cleared with it (invalidation,
   * lock, refresh, revoke, a new view) and never by another source. */
  hiddenParent: string | null;
  error: string;
};
type ObservationEvent =
  | { type: "grant-start" | "revoke-start" }
  | { type: "read-start"; mode: "refresh" | "next" }
  | {
      type: "grant-result";
      intent: number;
      granted: boolean;
      state: SourceState;
    }
  | { type: "revoke-result"; intent: number; state: SourceState }
  | { type: "page"; intent: number; page: CatalogPage }
  | { type: "invalidate"; state: SourceState }
  | { type: "error"; intent: number; error: WorkbenchError }
  | { type: "select"; key: string }
  | { type: "locate"; key: string }
  | { type: "locate-hidden"; key: string };

export function emptyObservation(state: SourceState): Observation {
  return {
    state,
    intent: 0,
    pendingGrantIntent: null,
    authorized: false,
    operation: null,
    rows: [],
    coverage: null,
    observedAt: null,
    continuation: null,
    selected: null,
    hiddenParent: null,
    error: "",
  };
}

/** Clear all data derived from that read, including a selection or cursor. */
function clearObservation(observation: Observation): Observation {
  return {
    ...emptyObservation(observation.state),
    intent: observation.intent,
    authorized: observation.authorized,
  };
}

export function reduceObservation(
  observation: Observation,
  event: ObservationEvent,
): Observation {
  if ("intent" in event && event.intent !== observation.intent)
    return observation;
  const acceptsState = (state: SourceState) =>
    state.revision > observation.state.revision ||
    (state.revision === observation.state.revision &&
      state.status === observation.state.status &&
      state.reason === observation.state.reason);
  switch (event.type) {
    case "grant-start":
    case "revoke-start": {
      const intent = observation.intent + 1;
      const granting = event.type === "grant-start";
      return {
        ...clearObservation(observation),
        intent,
        pendingGrantIntent: granting ? intent : null,
        authorized: false,
        operation: granting ? "grant" : "revoke",
      };
    }
    case "read-start":
      if (!observation.authorized) return observation;
      return {
        ...(event.mode === "refresh"
          ? clearObservation(observation)
          : observation),
        intent: observation.intent + 1,
        operation: event.mode,
        error: "",
      };
    case "invalidate":
      // A revoke reply can publish this revision before its notification.
      // Equal revisions are idempotent, including during a new local grant.
      if (event.state.revision <= observation.state.revision)
        return observation;
      return {
        ...clearObservation(observation),
        state: event.state,
        authorized: false,
        // A notice generated before this grant can arrive while it waits.
        // Only its reply can settle it. The core separately seals a grant
        // when invalidation occurred after preparation began.
        pendingGrantIntent: observation.pendingGrantIntent,
      };
    case "grant-result": {
      if (observation.pendingGrantIntent !== event.intent) return observation;
      const settled = {
        ...observation,
        pendingGrantIntent: null,
        operation: null,
      };
      if (
        !acceptsState(event.state) ||
        (event.granted && event.state.revision === observation.state.revision)
      )
        return settled;
      return {
        ...settled,
        state: event.state,
        authorized: event.granted,
      };
    }
    case "revoke-result":
      if (!acceptsState(event.state)) return observation;
      return {
        ...clearObservation(observation),
        state: event.state,
        authorized: false,
      };
    case "page": {
      if (
        !observation.authorized ||
        event.page.state.revision <= observation.state.revision ||
        (observation.operation !== "refresh" &&
          observation.operation !== "next")
      )
        return observation;
      const { state, rows, coverage, observedAt, continuation } = event.page;
      if (state.status !== "partial")
        return {
          ...clearObservation(observation),
          state,
          authorized: false,
        };
      return {
        ...observation,
        state,
        rows: [...observation.rows, ...rows],
        coverage,
        observedAt,
        continuation,
        operation: null,
      };
    }
    case "error": {
      if (observation.operation === null)
        return observation.pendingGrantIntent === event.intent
          ? { ...observation, pendingGrantIntent: null }
          : observation;
      // A permission or service error also fails closed when no matching
      // invalidation arrived. Revoke never restores the erased observation.
      const lost =
        event.error.code === "FORBIDDEN" ||
        event.error.code === "SERVICE_UNAVAILABLE";
      const current = lost ? clearObservation(observation) : observation;
      return {
        ...current,
        authorized: !lost && current.authorized,
        pendingGrantIntent: null,
        operation: null,
        continuation:
          observation.operation === "next" ? null : current.continuation,
        error: event.error.message,
      };
    }
    case "select":
      return observation.rows.some(({ key }) => key === event.key)
        ? {
            ...observation,
            selected: observation.selected === event.key ? null : event.key,
          }
        : observation;
    case "locate":
      // Jumping to a loaded parent selects it and never toggles it off. A key
      // that is not a loaded row of this source changes nothing.
      return observation.rows.some(({ key }) => key === event.key)
        ? { ...observation, selected: event.key, hiddenParent: null }
        : observation;
    case "locate-hidden":
      // Only a parent that is a loaded row of this observation is hinted.
      return observation.rows.some(({ key }) => key === event.key)
        ? { ...observation, hiddenParent: event.key }
        : observation;
  }
}

const sourceNames: Record<Source, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "deepseek-harness-desktop": "DSH Desktop",
  "kimi-work": "Kimi Work",
};
const reasons: Record<NonNullable<SourceState["reason"]>, string> = {
  disabled: "此版本默认关闭 Codex 读取",
  "not-integrated": "读取入口尚未接入",
  "endpoint-unavailable": "官方读取端点不可用",
  "sdk-unavailable": "官方 SDK 不可用",
  "scope-unverified": "无法验证项目目录或来源范围",
  "capture-locked": "采集已暂停。恢复后需要重新允许。",
  "partial-coverage": "已加载本次返回的观察结果",
  "changed-while-paging": "分页中出现了重复项，列表可能已变动",
  budget: "已达到本次查询上限",
  timeout: "读取超时，已清除本次观察",
  "transport-lost":
    "来源连接中断，已清除本次观察。请重新允许读取。若仍中断，请完整退出工作台后重试。",
  "invalid-response": "来源响应无法验证，已清除本次观察",
  "auth-required": "来源需要认证",
  quota: "来源额度受限",
  "provider-refused": "来源拒绝了读取请求",
  "source-error": "来源读取失败",
  "service-unavailable": "本地项目服务不可用",
};
/** Codex-specific meanings where the shared wording would mislead. */
const codexReasons: Partial<
  Record<NonNullable<SourceState["reason"]>, string>
> = {
  "endpoint-unavailable": "无法确认固定的官方组件与版本，未读取",
  "scope-unverified": "无法验证项目目录、默认资料目录或已有索引",
  budget: "已达到本次查询上限，未加载更多",
};
const kindLabels: Record<CodexRowKind, string> = {
  session: "会话",
  fork: "分叉",
  child: "子 Agent",
  unknown: "类型未知",
};
const scopeNotes: Partial<Record<Source, string>> = {
  "claude-code": "按 Claude SDK 的目录分类。",
  codex:
    "官方索引中工作目录完全相同的会话。运行状态未知，不显示实时活动或发送能力。",
};
const grantLabels: Partial<Record<Source, string>> = {
  "claude-code": "允许读取根会话",
  codex: "允许读取 Codex 会话",
};
const listLabels: Partial<Record<Source, string>> = {
  "claude-code": "已加载的根会话",
  codex: "已加载的 Codex 会话",
};
const emptyTexts: Partial<Record<Source, string>> = {
  "claude-code": "这次查询没有返回可展示的根会话，历史完整性未证。",
  codex: "这次索引查询没有返回可展示的会话，历史完整性未证。",
};

function isCodexRow(row: CatalogRow): row is CodexCatalogRow {
  return "kind" in row;
}

const archivedLabels: Record<Archived, string> = {
  yes: "已归档",
  no: "未归档",
  unknown: "归档未知",
};
const sourceOrder: readonly Source[] = [
  "claude-code",
  ...CATALOG_SOURCES.filter((source) => source !== "claude-code"),
];

type View = {
  id: string;
  sequence: number;
  sources: Map<Source, Observation>;
};
type Filter = Archived | "all";

function statusText(observation: Observation, source: Source): string {
  if (observation.operation === "grant") return "等待授权确认";
  if (observation.operation === "revoke") return "正在撤回读取权限";
  if (observation.operation === "refresh" || observation.operation === "next")
    return "正在读取会话目录";
  const { state } = observation;
  if (
    !observation.authorized &&
    observation.error &&
    (state.status === "idle" || state.status === "partial")
  )
    return "读取权限已失效";
  if (source === "codex" && state.reason === "partial-coverage")
    return observation.continuation
      ? "已加载部分索引结果，可继续加载"
      : "本次索引查询已结束（范围有限，不代表全部历史）";
  if (state.reason)
    return (
      (source === "codex" ? codexReasons[state.reason] : undefined) ??
      reasons[state.reason]
    );
  switch (state.status) {
    case "ungranted":
      return "尚未允许读取";
    case "idle":
      return "已允许，尚未读取";
    case "reading":
      return "正在读取会话目录";
    default:
      return "正在确认来源状态";
  }
}

export function SessionCatalog({
  api,
  projectId,
  navigation,
}: {
  api: CatalogAPI;
  projectId: string;
  navigation: RefObject<number>;
}) {
  const current = useRef<View | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [openError, setOpenError] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const rowButtons = useRef(new Map<string, HTMLButtonElement>());

  function publish(next: View) {
    current.current = next;
    setView(next);
  }

  function apply(
    expected: { id: string; sequence: number },
    source: Source,
    event: ObservationEvent,
  ): Observation | undefined {
    const active = current.current;
    if (
      !active ||
      active.sequence !== navigation.current ||
      active.sequence !== expected.sequence ||
      active.id !== expected.id
    )
      return;
    const previous = active.sources.get(source);
    if (!previous) return;
    const updated = reduceObservation(previous, event);
    if (updated !== previous)
      publish({
        ...active,
        sources: new Map(active.sources).set(source, updated),
      });
    return updated;
  }

  useEffect(() => {
    const sequence = ++navigation.current;
    const pending = new Map<string, CatalogInvalidation>();
    const noticeKey = (viewId: string, source: Source) => viewId + ":" + source;
    function invalidated(notice: CatalogInvalidation) {
      if (navigation.current !== sequence) return;
      if (!current.current) {
        // Notices can precede the open reply. A previous view's higher
        // revision cannot suppress a notice for the view opening now.
        const key = noticeKey(notice.viewId, notice.source);
        if ((pending.get(key)?.state.revision ?? -1) < notice.state.revision)
          pending.set(key, notice);
        return;
      }
      apply({ id: notice.viewId, sequence }, notice.source, {
        type: "invalidate",
        state: notice.state,
      });
    }
    function install(opened: OpenCatalogOutcome) {
      const sources = new Map<Source, Observation>();
      for (const state of opened.sources) {
        const notice = pending.get(noticeKey(opened.viewId, state.source));
        const initial = emptyObservation(state);
        sources.set(
          state.source,
          notice
            ? reduceObservation(initial, {
                type: "invalidate",
                state: notice.state,
              })
            : initial,
        );
      }
      pending.clear();
      publish({ id: opened.viewId, sequence, sources });
    }

    const unsubscribe = api.onCatalogInvalidated(invalidated);
    void api.openCatalog({ projectId, n: sequence }).then((result) => {
      if (navigation.current !== sequence) return;
      if (result.ok) install(result.value);
      else setOpenError(result.error.message);
    });
    return () => {
      unsubscribe();
      current.current = null;
      if (navigation.current === sequence)
        void api.closeCatalog({ n: ++navigation.current });
    };
    // App supplies a stable API and a document-wide sequence shared with its
    // synchronous leave handler. Each mount corresponds to one project view.
  }, [api, navigation, projectId]);

  async function authorize(active: View, source: Source, allow: boolean) {
    const latest = current.current?.sources.get(source);
    if (
      !latest ||
      (allow
        ? latest.authorized ||
          latest.operation !== null ||
          latest.pendingGrantIntent !== null
        : !latest.authorized && latest.pendingGrantIntent === null)
    )
      return;
    const next = apply(active, source, {
      type: allow ? "grant-start" : "revoke-start",
    });
    if (!next) return;
    const { intent } = next;
    const target = { viewId: active.id, source };
    if (allow) {
      const result = await api.grantCatalogSource(target);
      if (result.ok && result.value.state.source === source)
        apply(active, source, {
          type: "grant-result",
          intent,
          ...result.value,
        });
      else if (!result.ok)
        apply(active, source, { type: "error", intent, error: result.error });
      return;
    }
    const result = await api.revokeCatalogSource(target);
    if (result.ok && result.value.state.source === source)
      apply(active, source, { type: "revoke-result", intent, ...result.value });
    else if (!result.ok)
      apply(active, source, { type: "error", intent, error: result.error });
  }

  async function load(active: View, source: Source, mode: "refresh" | "next") {
    const latest = current.current?.sources.get(source);
    if (
      !latest?.authorized ||
      latest.operation === "refresh" ||
      (mode === "next" && latest.operation)
    )
      return;
    const { continuation } = latest;
    if (mode === "next" && continuation === null) return;
    const next = apply(active, source, { type: "read-start", mode });
    if (!next) return;
    const { intent } = next;
    const target = { viewId: active.id, source };
    const result = await api.readCatalog(
      mode === "next" && continuation
        ? { ...target, mode, continuation }
        : { ...target, mode: "refresh" },
    );
    if (
      result.ok &&
      result.value.viewId === active.id &&
      result.value.state.source === source
    )
      apply(active, source, { type: "page", intent, page: result.value });
    else if (!result.ok)
      apply(active, source, { type: "error", intent, error: result.error });
  }

  /** Select and focus the loaded parent row of the same list, if visible. */
  function locate(active: View, source: Source, parentKey: string) {
    const latest = current.current?.sources.get(source);
    const parent = latest?.rows.find(({ key }) => key === parentKey);
    if (!parent) return;
    if (filter !== "all" && parent.archived !== filter) {
      // Report it instead of selecting an invisible row (bound to this view
      // and source by apply's guards, cleared with this observation).
      apply(active, source, { type: "locate-hidden", key: parentKey });
      return;
    }
    // Commit the selection before moving focus to the exact parent button.
    flushSync(() => apply(active, source, { type: "locate", key: parentKey }));
    const button = rowButtons.current.get(parentKey);
    button?.focus();
    button?.scrollIntoView({ block: "nearest" });
  }

  return (
    // Identify this open view for same-view acceptance. The token is already
    // issued to this document by openCatalog and contains no vendor data.
    <section
      className="session-catalog"
      aria-label="会话目录"
      data-catalog-view-id={view?.id}
    >
      <h2>会话目录</h2>
      <p className="catalog-note">只读显示已授权来源的元数据，完整性未证。</p>
      {!view && (
        <p role={openError ? "alert" : "status"}>
          {openError || "正在打开会话目录…"}
        </p>
      )}
      {view && (
        <ul className="catalog-sources">
          {sourceOrder.map((source) => {
            const observation = view.sources.get(source);
            if (!observation) return null;
            const {
              authorized,
              operation,
              state,
              rows,
              coverage,
              observedAt,
              continuation,
            } = observation;
            const visibleRows = rows.filter(
              (row) => filter === "all" || row.archived === filter,
            );
            const grantLabel = grantLabels[source];
            const allow =
              grantLabel !== undefined &&
              !authorized &&
              (state.status !== "unavailable" ||
                state.reason === "scope-unverified") &&
              state.reason !== "service-unavailable" &&
              observation.pendingGrantIntent === null &&
              operation !== "revoke";
            return (
              <li key={source} className="catalog-source">
                <div className="catalog-source-head">
                  <div>
                    <h3>{sourceNames[source]}</h3>
                    <p className="catalog-note" role="status">
                      {statusText(observation, source)}
                    </p>
                    {scopeNotes[source] && state.status !== "unavailable" && (
                      <p className="catalog-note">{scopeNotes[source]}</p>
                    )}
                  </div>
                  <div className="catalog-actions">
                    {allow && (
                      <button
                        type="button"
                        onClick={() => void authorize(view, source, true)}
                      >
                        {grantLabel}
                      </button>
                    )}
                    {authorized && (
                      <button
                        type="button"
                        disabled={operation === "refresh"}
                        onClick={() => void load(view, source, "refresh")}
                      >
                        刷新
                      </button>
                    )}
                    {(authorized ||
                      observation.pendingGrantIntent !== null) && (
                      <button
                        type="button"
                        className="catalog-revoke"
                        onClick={() => void authorize(view, source, false)}
                      >
                        撤回读取权限
                      </button>
                    )}
                  </div>
                </div>
                {observation.error && (
                  <p className="form-error" role="alert">
                    {observation.error}
                  </p>
                )}
                {observation.hiddenParent !== null &&
                  rows.some(
                    ({ key, archived }) =>
                      key === observation.hiddenParent &&
                      filter !== "all" &&
                      archived !== filter,
                  ) && (
                    <p className="catalog-note" role="status">
                      父会话已加载，但被当前筛选隐藏。切换到“全部”后可定位。
                    </p>
                  )}
                {coverage && (
                  <div className="catalog-observation">
                    <div className="catalog-observation-head">
                      <div>
                        <p>
                          已加载 {coverage.totalVisible} 个唯一会话 · 已观察{" "}
                          {coverage.totalScannedPages} 页、
                          {coverage.totalScannedRawRows} 项来源记录
                        </p>
                        {observedAt && (
                          <p className="catalog-note">
                            最近观察{" "}
                            <time dateTime={observedAt}>
                              {new Date(observedAt).toLocaleString("zh-CN")}
                            </time>
                          </p>
                        )}
                        {(coverage.pageExcludedCount > 0 ||
                          coverage.pageDuplicateCount > 0) && (
                          <p className="catalog-note">
                            本页排除 {coverage.pageExcludedCount} 项，去重{" "}
                            {coverage.pageDuplicateCount} 项。
                          </p>
                        )}
                      </div>
                      {rows.length > 0 && (
                        <label className="catalog-filter">
                          筛选已加载记录
                          <select
                            value={filter}
                            onChange={(event) =>
                              setFilter(event.currentTarget.value as Filter)
                            }
                          >
                            <option value="all">全部</option>
                            <option value="yes">已归档</option>
                            <option value="no">未归档</option>
                            <option value="unknown">归档未知</option>
                          </select>
                        </label>
                      )}
                    </div>
                    {rows.length === 0 ? (
                      <p>
                        {emptyTexts[source] ?? "这次查询没有返回可展示的会话。"}
                      </p>
                    ) : visibleRows.length === 0 ? (
                      <p>已加载记录中没有符合此筛选的会话。</p>
                    ) : (
                      <ul
                        className="catalog-roots"
                        aria-label={listLabels[source] ?? "已加载的会话"}
                      >
                        {visibleRows.map((row) => (
                          <li key={row.key}>
                            <button
                              type="button"
                              ref={(node) => {
                                if (node) rowButtons.current.set(row.key, node);
                                else rowButtons.current.delete(row.key);
                              }}
                              aria-pressed={observation.selected === row.key}
                              onClick={() =>
                                apply(view, source, {
                                  type: "select",
                                  key: row.key,
                                })
                              }
                            >
                              <strong>{row.displayLabel}</strong>
                              {row.updatedAt ? (
                                <time dateTime={row.updatedAt}>
                                  {new Date(row.updatedAt).toLocaleString(
                                    "zh-CN",
                                  )}
                                </time>
                              ) : (
                                <span>更新时间未知</span>
                              )}
                              <span>{archivedLabels[row.archived]}</span>
                              {isCodexRow(row) && (
                                <span className="catalog-kind">
                                  {kindLabels[row.kind]}
                                </span>
                              )}
                            </button>
                            {isCodexRow(row) && (
                              <CodexRelation
                                row={row}
                                rows={rows}
                                onLocate={(parentKey) =>
                                  locate(view, source, parentKey)
                                }
                              />
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {continuation && (
                      <button
                        type="button"
                        disabled={operation !== null}
                        onClick={() => void load(view, source, "next")}
                      >
                        加载更多
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * The verified relation of one Codex row. Only a parentKey that names a
 * loaded row of this same list becomes a locate action; a reserved key whose
 * parent has not arrived reads "not loaded", and contradictions, self
 * references and cycles arrive from the service as parent-unknown.
 */
function CodexRelation({
  row,
  rows,
  onLocate,
}: {
  row: CodexCatalogRow;
  rows: CatalogRow[];
  onLocate: (parentKey: string) => void;
}) {
  if (row.relation === "none") return null;
  if (row.relation === "parent-unknown")
    return (
      <span className="catalog-relation">
        {row.kind === "child" ? "父会话未知" : "关系未知"}
      </span>
    );
  const forked = row.relation === "forked-from";
  const parent = rows.find(({ key }) => key === row.parentKey);
  if (!parent || row.parentKey === null)
    return (
      <span className="catalog-relation">
        {forked ? "来源会话未加载" : "父会话未加载"}
      </span>
    );
  const parentKey = row.parentKey;
  return (
    <button
      type="button"
      className="catalog-relation catalog-locate"
      onClick={() => onLocate(parentKey)}
    >
      {forked ? "定位来源会话" : "定位父会话"} {parent.displayLabel}
    </button>
  );
}
