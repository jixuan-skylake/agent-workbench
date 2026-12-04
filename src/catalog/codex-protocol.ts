/**
 * Pure Codex app-server protocol for the read-only session catalog.
 *
 * Responsibility: build the only three outbound JSONL frames the workbench may
 * send to its own official helper (initialize, initialized, thread/list),
 * classify each inbound line, check the initialize reply and project one
 * thread/list result into the minimal catalog rows. This module performs no
 * process, filesystem, network, clock or logging work; the main-process client
 * that owns the helper supplies lines and acts on the result.
 *
 * Boundaries and agreed decisions (INTEGRATION-DECISIONS-V1.2 and design V3):
 * - thread/list always pins the exact bound directory string, the existing
 *   state index as candidate source (useStateDbOnly), currentAccountOnly,
 *   six source kinds, every model provider and one archived/active lane
 *   with an opaque cursor.
 *   The first request of each lane carries no vendor cursor. A failure never
 *   loosens these filters or switches to another method.
 * - The pinned helper can also probe session paths and read metadata headers
 *   and the legacy title index. Its normal startup may maintain or recover
 *   the shared index. Pages can reflect changes between requests.
 * - currentAccountOnly uses the helper's loaded sign-in identity. API-key
 *   mode skips account filtering, still subject to the directory and other
 *   filters. Legacy unscoped records may appear across accounts.
 * - Directory strings are compared exactly. Nothing here calls path.resolve or
 *   realpath to turn a relative, non-normalized, parent or worktree spelling
 *   into the authorized directory.
 * - The raw response can briefly hold names, previews and session file paths
 *   in memory. The projector discards these extra fields. It reads only id,
 *   cwd, ephemeral, updatedAt, source, forkedFromId and parentThreadId from
 *   each thread. It checks cwd against the bound project directory, distinct
 *   from the session file path. sessionId is not a root.
 * - Notifications are classified from `method` alone; `params` is never read
 *   because a configWarning body can contain configuration paths or values.
 * - Error replies require a string message but only the numeric code affects
 *   the reason. No authentication, quota or safety reason is inferred from text.
 *
 * The method names below come from the 0.171.0-alpha.13 generated app-server
 * JSON Schema (openai/codex, Apache-2.0; ServerNotification.json in the schema
 * set with manifest SHA-256 446f2dab…). Only names are copied, no schema text.
 */
import { posix } from "node:path";
import { isCatalogUuid } from "../shared/catalog.js";

/** The complete outbound allowlist. No other method is ever constructed. */
export const CODEX_OUTBOUND_METHODS = [
  "initialize",
  "initialized",
  "thread/list",
] as const;

/** All 87 server notifications of the pinned schema. */
export const CODEX_SERVER_NOTIFICATIONS: readonly string[] = Object.freeze([
  "error",
  "thread/started",
  "thread/status/changed",
  "thread/readState/changed",
  "thread/archived",
  "thread/deleted",
  "thread/unarchived",
  "thread/closed",
  "thread/reverted",
  "skills/changed",
  "thread/name/updated",
  "thread/section/changed",
  "thread/attachment/updated",
  "thread/goal/updated",
  "thread/prediction/updated",
  "thread/goal/cleared",
  "thread/queue/changed",
  "project/changed",
  "thread/project/updated",
  "thread/environment/connected",
  "thread/environment/disconnected",
  "thread/settings/updated",
  "thread/tokenUsage/updated",
  "turn/started",
  "hook/started",
  "turn/completed",
  "hook/completed",
  "turn/diff/updated",
  "turn/plan/updated",
  "item/started",
  "item/autoApprovalReview/started",
  "item/autoApprovalReview/completed",
  "autoApprovalReview/strictReviewRequired",
  "item/completed",
  "item/agentMessage/delta",
  "item/plan/delta",
  "command/exec/outputDelta",
  "process/outputDelta",
  "thread/search/partial",
  "process/exited",
  "item/commandExecution/outputDelta",
  "item/commandExecution/terminalInteraction",
  "item/fileChange/outputDelta",
  "item/fileChange/patchUpdated",
  "serverRequest/resolved",
  "item/mcpToolCall/progress",
  "mcpServer/oauthLogin/completed",
  "mcpServer/startupStatus/updated",
  "mcpServer/event/stream/notification",
  "account/updated",
  "account/gatewayOAuth/changed",
  "account/rateLimits/updated",
  "app/list/updated",
  "remoteControl/status/changed",
  "externalAgentConfig/import/progress",
  "externalAgentConfig/import/completed",
  "fs/changed",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
  "thread/compacted",
  "model/rerouted",
  "model/verification",
  "modelProvider/authRecoveryStarted",
  "modelProvider/authRecoveryCompleted",
  "turn/moderationMetadata",
  "model/safetyBuffering/updated",
  "warning",
  "guardianWarning",
  "deprecationNotice",
  "configWarning",
  "fuzzyFileSearch/sessionUpdated",
  "fuzzyFileSearch/sessionCompleted",
  "thread/realtime/started",
  "thread/realtime/itemAdded",
  "thread/realtime/item/started",
  "thread/realtime/item/transcript/delta",
  "thread/realtime/item/completed",
  "thread/realtime/transcript/delta",
  "thread/realtime/transcript/done",
  "thread/realtime/outputAudio/delta",
  "thread/realtime/sdp",
  "thread/realtime/error",
  "thread/realtime/closed",
  "windows/worldWritableWarning",
  "windowsSandbox/setupCompleted",
  "account/login/completed",
]);

/**
 * Opt out of every notification except configWarning. Without
 * --strict-config the vendor falls back to default configuration on an invalid
 * config and announces it only through this notification, so the client must
 * receive it and stop (design review B1). All others are irrelevant noise.
 */
export const CODEX_OPT_OUT_NOTIFICATIONS: readonly string[] = Object.freeze(
  CODEX_SERVER_NOTIFICATIONS.filter((name) => name !== "configWarning"),
);

/** Requested ThreadSourceKind values. subAgent covers every sub-agent variant;
 * `custom` sources have no kind and are a disclosed coverage gap. */
export const CODEX_SOURCE_KINDS = Object.freeze([
  "cli",
  "vscode",
  "exec",
  "appServer",
  "subAgent",
  "unknown",
] as const);

/** Transport bounds shared with the helper client (design V3 §7). */
export const MAX_CODEX_LINE_BYTES = 1024 * 1024;
export const MAX_CODEX_FRAMES_PER_REQUEST = 64;
export const MAX_CODEX_NOTIFICATIONS_PER_REQUEST = 32;
export const MAX_CODEX_CURSOR_BYTES = 4096;
const maxPageLimit = 25;
// 9999-12-31T23:59:59Z, the largest second an ISO-8601 year can show.
const maxTimestampSeconds = 253_402_300_799;

export type CodexLane = "active" | "archived";

/** One position of the two-lane walk. A null cursor starts a lane. */
export interface CodexPosition {
  readonly lane: CodexLane;
  readonly cursor: string | null;
}

export type CodexKind = "session" | "fork" | "child" | "unknown";
export type CodexRelation =
  "none" | "forked-from" | "parent" | "parent-unknown";

/** A projected thread. parentUuid is a native id for the trusted catalog only;
 * the catalog replaces it with an opaque key before anything is published. */
export interface CodexProjectedThread {
  uuid: string;
  updatedAt: string;
  kind: CodexKind;
  relation: CodexRelation;
  parentUuid: string | null;
}

export interface CodexThreadPage {
  rawCount: number;
  rows: CodexProjectedThread[];
  excluded: number;
  /** The vendor's own continuation. An explicit null is the only end-of-lane
   * signal; a page without the field is rejected as malformed. */
  nextCursor: string | null;
}

/** Stop classes produced by the protocol layer. */
export type CodexStop = "config-warning";

export type CodexInbound =
  | { type: "response"; result: unknown }
  | { type: "error"; reason: "service-unavailable" | "source-error" }
  | { type: "notification"; stop: CodexStop | null }
  | { type: "violation" };

/**
 * Public reason for a protocol stop. The current public reason table is shared
 * with the renderer and has no Codex-specific entry yet, so a configuration
 * fallback is reported as a source error. Keep this as the single mapping point.
 */
export function codexStopReason(stop: CodexStop): "source-error" {
  switch (stop) {
    case "config-warning":
      return "source-error";
  }
}

function isPrintableAscii(value: string, allowSpace: boolean): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code > 0x7e || code < (allowSpace ? 0x20 : 0x21)) return false;
  }
  return true;
}

function hasControl(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * An exact absolute directory: already POSIX-normalized, no trailing slash
 * (except "/"), no control characters. This is a rejection check only; it never
 * rewrites the value into another spelling that would then be authorized.
 */
export function isExactAbsoluteDirectory(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    !hasControl(value) &&
    posix.normalize(value) === value &&
    (value === "/" || !value.endsWith("/"))
  );
}

export function isCodexCursor(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= MAX_CODEX_CURSOR_BYTES &&
    isPrintableAscii(value, false)
  );
}

function frame(value: unknown): string {
  // JSON.stringify escapes control characters, so each frame is one line.
  return `${JSON.stringify(value)}\n`;
}

/** Request 0. Uses the workbench's own client name, never a vendor-reserved
 * one. explicitGatewayOauth is sticky for this private helper only and keeps
 * it from opening browser authorization; it changes no persistent setting. */
export function buildInitializeFrame(clientVersion: string): string {
  if (
    clientVersion.length < 1 ||
    clientVersion.length > 64 ||
    !isPrintableAscii(clientVersion, false)
  )
    throw new RangeError("Invalid client version.");
  return frame({
    id: 0,
    method: "initialize",
    params: {
      clientInfo: {
        name: "agent_workbench",
        title: "Agent Workbench",
        version: clientVersion,
      },
      capabilities: {
        experimentalApi: false,
        explicitGatewayOauth: true,
        optOutNotificationMethods: [...CODEX_OPT_OUT_NOTIFICATIONS],
      },
    },
  });
}

/** The client notification has no params in the pinned schema. */
export function buildInitializedFrame(): string {
  return frame({ method: "initialized" });
}

/**
 * One catalog page request. ids start at 1 (0 is initialize); the caller keeps
 * a single request in flight. A non-null cursor must be the vendor nextCursor
 * from the previous successful page of the same helper and lane.
 */
export function buildThreadListFrame(input: {
  id: number;
  cwd: string;
  position: CodexPosition;
  limit: number;
}): string {
  const { id, cwd, position, limit } = input;
  if (!Number.isSafeInteger(id) || id < 1) throw new RangeError("Invalid id.");
  if (!isExactAbsoluteDirectory(cwd)) throw new RangeError("Invalid cwd.");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxPageLimit)
    throw new RangeError("Invalid limit.");
  if (position.lane !== "active" && position.lane !== "archived")
    throw new RangeError("Invalid lane.");
  if (position.cursor !== null && !isCodexCursor(position.cursor))
    throw new RangeError("Invalid cursor.");
  return frame({
    id,
    method: "thread/list",
    params: {
      cwd,
      useStateDbOnly: true,
      currentAccountOnly: true,
      modelProviders: [],
      sourceKinds: [...CODEX_SOURCE_KINDS],
      archived: position.lane === "archived",
      limit,
      sortKey: "created_at",
      sortDirection: "desc",
      cursor: position.cursor,
    },
  });
}

type Field = { present: false } | { present: true; value: unknown };

function isPlainObject(value: unknown): value is object {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Read one own data property without invoking getters. An accessor is not
 * something JSON.parse produces, so it is reported as malformed (undefined). */
function field(record: object, key: string): Field | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor) return { present: false };
  if (!Object.hasOwn(descriptor, "value")) return;
  return { present: true, value: descriptor.value };
}

function valueOf(record: object, key: string): unknown {
  const read = field(record, key);
  return read?.present ? read.value : undefined;
}

/** The object's own keys are exactly one of the allowed sets. */
function keysWithin(
  record: object,
  required: string[],
  optional: string[],
): boolean {
  const keys = Reflect.ownKeys(record);
  if (!required.every((key) => keys.includes(key))) return false;
  return keys.every(
    (key) =>
      typeof key === "string" &&
      (required.includes(key) || optional.includes(key)),
  );
}

/**
 * Classify a parsed inbound message. inFlightId is the id of the single
 * outstanding request, or null when none is outstanding.
 */
export function classifyInboundMessage(
  message: unknown,
  inFlightId: number | null,
): CodexInbound {
  const violation = { type: "violation" } as const;
  try {
    if (!isPlainObject(message)) return violation;
    const method = field(message, "method");
    if (!method) return violation;
    if (method.present) {
      // A server request (method with id) is never answered, including token
      // refresh: answering would act on the user's account.
      if (Object.hasOwn(message, "id")) return violation;
      if (typeof method.value !== "string") return violation;
      return {
        type: "notification",
        stop: method.value === "configWarning" ? "config-warning" : null,
      };
    }

    if (
      inFlightId === null ||
      (!keysWithin(message, ["id", "result"], ["jsonrpc"]) &&
        !keysWithin(message, ["id", "error"], ["jsonrpc"]))
    )
      return violation;
    const jsonrpc = field(message, "jsonrpc");
    if (!jsonrpc || (jsonrpc.present && jsonrpc.value !== "2.0"))
      return violation;
    if (valueOf(message, "id") !== inFlightId) return violation;

    const result = field(message, "result");
    if (!result) return violation;
    if (result.present) return { type: "response", result: result.value };

    const error = valueOf(message, "error");
    if (
      !isPlainObject(error) ||
      !keysWithin(error, ["code", "message"], ["data"])
    )
      return violation;
    const code = valueOf(error, "code");
    if (
      typeof code !== "number" ||
      !Number.isSafeInteger(code) ||
      typeof valueOf(error, "message") !== "string"
    )
      return violation;
    // Only the overload code is distinguished. Index-unavailable has no frozen
    // code yet, so it stays a source error and is never retried more loosely.
    return {
      type: "error",
      reason: code === -32001 ? "service-unavailable" : "source-error",
    };
  } catch {
    return violation;
  }
}

/** Classify one stdout line (without its newline). Oversize lines are rejected
 * before JSON parsing so a hostile line cannot allocate a large object. */
export function classifyInboundLine(
  line: string,
  inFlightId: number | null,
): CodexInbound {
  if (
    line.length > MAX_CODEX_LINE_BYTES ||
    Buffer.byteLength(line, "utf8") > MAX_CODEX_LINE_BYTES
  )
    return { type: "violation" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return { type: "violation" };
  }
  return classifyInboundMessage(parsed, inFlightId);
}

/** Escape a literal for a Unicode-mode regular expression. Only syntax
 * characters are escaped: in "u" mode an escaped "-" outside a class throws. */
function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/**
 * True if the user agent contains the exact version as a standalone token:
 * no letter, digit, underscore, dot or dash directly before or after it. This
 * is the rule the isolated G1 run applied to the pinned binary's reply
 * (Unicode-aware like its Python \w), so "0.171.0-alpha.130" or
 * "0.171.0-alpha.13-dev" never pass for "0.171.0-alpha.13".
 */
function hasVersionToken(userAgent: string, version: string): boolean {
  const word = "[\\p{L}\\p{N}_.-]";
  return new RegExp(
    `(?<!${word})${escapeRegExp(version)}(?!${word})`,
    "u",
  ).test(userAgent);
}

/**
 * Cross-check the peer's self-reported initialize reply. This is not identity
 * proof (the component gate is); it only rejects a peer that reports another
 * home, platform or version. codexHome must equal the expected string
 * exactly; the user agent must be a bounded string without control characters
 * that carries the exact version token. Only the home is returned: the full
 * user agent is checked in place and never kept or logged.
 */
export function readInitializeResult(
  result: unknown,
  expected: { codexHome: string; version: string },
): { codexHome: string } | undefined {
  try {
    if (
      !isPlainObject(result) ||
      !isExactAbsoluteDirectory(expected.codexHome) ||
      expected.version.length < 1
    )
      return;
    const codexHome = valueOf(result, "codexHome");
    const userAgent = valueOf(result, "userAgent");
    if (
      codexHome !== expected.codexHome ||
      valueOf(result, "platformOs") !== "macos" ||
      valueOf(result, "platformFamily") !== "unix" ||
      typeof userAgent !== "string" ||
      userAgent.length < 1 ||
      userAgent.length > 512 ||
      hasControl(userAgent) ||
      !hasVersionToken(userAgent, expected.version)
    )
      return;
    return { codexHome };
  } catch {
    return;
  }
}

const unknownRelation = {
  kind: "unknown",
  relation: "parent-unknown",
  parentUuid: null,
} as const;
const childWithoutParent = {
  kind: "child",
  relation: "parent-unknown",
  parentUuid: null,
} as const;
const rootSources = new Set(["cli", "vscode", "exec", "appServer"]);
const parentlessSubAgents = new Set([
  "review",
  "compact",
  "memory_consolidation",
]);

type Classification = Pick<
  CodexProjectedThread,
  "kind" | "relation" | "parentUuid"
>;

/** A field that is absent or null carries no relation evidence. */
function nullish(value: unknown): boolean {
  return value === null || value === undefined;
}

/**
 * A relation id field after the row-wide sanity check: null when absent or
 * null (no evidence), the lowercase id when it is a UUID other than the row
 * itself, or undefined when it is malformed or names the row itself in any
 * letter case. undefined poisons the whole row to "unknown".
 */
function relationId(value: unknown, uuid: string): string | null | undefined {
  if (nullish(value)) return null;
  if (!isCatalogUuid(value)) return;
  const id = value.toLowerCase();
  return id === uuid ? undefined : id;
}

/**
 * Kind and direct relation from native fields only (design V3 §6.2). Fork
 * evidence is forkedFromId; child evidence is
 * source.subAgent.thread_spawn.parent_thread_id, cross-checked against
 * parentThreadId when both are present. A null forkedFromId does not prove an
 * independent root, so non-sub-agent rows are "session", not "root".
 *
 * forkedFromId and parentThreadId are validated for every row before any
 * source branch is chosen: a non-null malformed value, or one naming the row
 * itself (any letter case), makes the row "unknown" with no parent, so no
 * proven edge or reserved parent key can come from a damaged row. A valid
 * fork may coexist with valid spawn evidence (the fields are independent in
 * the schema); the direct spawn parent is then the one shown. Any other
 * contradiction or unrecognized shape is also "unknown".
 */
function classify(row: object, uuid: string): Classification {
  const source = valueOf(row, "source");
  const forked = relationId(valueOf(row, "forkedFromId"), uuid);
  const reportedParent = relationId(valueOf(row, "parentThreadId"), uuid);
  if (forked === undefined || reportedParent === undefined)
    return unknownRelation;

  if (typeof source === "string" && rootSources.has(source)) {
    // parentThreadId is only set for sub-agents; on another source it contradicts.
    if (reportedParent !== null) return unknownRelation;
    return forked === null
      ? { kind: "session", relation: "none", parentUuid: null }
      : { kind: "fork", relation: "forked-from", parentUuid: forked };
  }

  if (!isPlainObject(source) || !keysWithin(source, ["subAgent"], []))
    return unknownRelation;
  const subAgent = valueOf(source, "subAgent");
  if (typeof subAgent === "string")
    return parentlessSubAgents.has(subAgent)
      ? childWithoutParent
      : unknownRelation;
  if (!isPlainObject(subAgent)) return unknownRelation;
  if (keysWithin(subAgent, ["other"], []))
    return typeof valueOf(subAgent, "other") === "string"
      ? childWithoutParent
      : unknownRelation;
  if (!keysWithin(subAgent, ["thread_spawn"], [])) return unknownRelation;
  const spawn = valueOf(subAgent, "thread_spawn");
  if (!isPlainObject(spawn)) return unknownRelation;
  // A spawn parent is required evidence here, so absence is also unknown.
  const parentUuid = relationId(valueOf(spawn, "parent_thread_id"), uuid);
  if (parentUuid === null || parentUuid === undefined) return unknownRelation;
  if (reportedParent !== null && reportedParent !== parentUuid)
    return unknownRelation;
  return { kind: "child", relation: "parent", parentUuid };
}

function timestamp(value: unknown): string | undefined {
  if (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= maxTimestampSeconds
  )
    return new Date(value * 1000).toISOString();
}

/**
 * Project one thread/list result. Returns undefined for a malformed page (the
 * caller reports invalid-response and publishes nothing from it), including a
 * page without nextCursor: the pinned Rust response always serializes that
 * field, so its absence must not be taken as the end of a lane. Individual
 * rows outside the exact directory, ephemeral, or with an invalid id or time
 * are excluded and counted; they are not errors. Archived state comes from the
 * request lane, never from the row.
 */
export function projectThreadList(
  result: unknown,
  request: { cwd: string; limit: number },
): CodexThreadPage | undefined {
  try {
    if (!isPlainObject(result) || !isExactAbsoluteDirectory(request.cwd))
      return;
    const data = field(result, "data");
    const next = field(result, "nextCursor");
    if (!data?.present || !next?.present) return;
    const list = data.value;
    if (
      !Array.isArray(list) ||
      Object.getPrototypeOf(list) !== Array.prototype ||
      list.length > request.limit
    )
      return;
    const nextCursor = next.value;
    if (nextCursor !== null && !isCodexCursor(nextCursor)) return;

    const rows: CodexProjectedThread[] = [];
    let excluded = 0;
    for (let index = 0; index < list.length; index++) {
      const entry = Object.getOwnPropertyDescriptor(list, index);
      if (!entry || !Object.hasOwn(entry, "value")) return;
      const row: unknown = entry.value;
      if (!isPlainObject(row)) return;
      for (const key of [
        "id",
        "cwd",
        "ephemeral",
        "updatedAt",
        "source",
        "forkedFromId",
        "parentThreadId",
      ]) {
        if (!field(row, key)) return;
      }
      const id = valueOf(row, "id");
      const updatedAt = timestamp(valueOf(row, "updatedAt"));
      if (
        !isCatalogUuid(id) ||
        valueOf(row, "cwd") !== request.cwd ||
        valueOf(row, "ephemeral") !== false ||
        updatedAt === undefined
      ) {
        excluded++;
        continue;
      }
      const uuid = id.toLowerCase();
      rows.push({ uuid, updatedAt, ...classify(row, uuid) });
    }
    return { rawCount: list.length, rows, excluded, nextCursor };
  } catch {
    return;
  }
}
