/**
 * Public, process-neutral catalog contracts. Only projected roots and bounded
 * observations cross this boundary. Directory identities, source instances and
 * complete provider UUIDs belong to the trusted catalog service.
 */
import type { Result } from "./contracts.js";

export const CATALOG_SOURCES = [
  "codex",
  "claude-code",
  "deepseek-harness-desktop",
  "kimi-work",
] as const;
export type Source = (typeof CATALOG_SOURCES)[number];
export type R<T> = Promise<Result<T>>;
export type Archived = "yes" | "no" | "unknown";

// "disabled" is published only by main for a source whose reader is
// deliberately not wired in this build (Codex by default). The portable core
// never produces it, and it is valid only with the "unavailable" status.
const reasonsByStatus = {
  unavailable: [
    "disabled",
    "not-integrated",
    "endpoint-unavailable",
    "sdk-unavailable",
    "scope-unverified",
  ],
  ungranted: [null, "capture-locked"],
  idle: [null],
  reading: [null],
  partial: ["partial-coverage", "changed-while-paging", "budget"],
  interrupted: [
    "timeout",
    "transport-lost",
    "invalid-response",
    "auth-required",
    "quota",
    "provider-refused",
    "source-error",
    "service-unavailable",
  ],
} as const;

type SourceStatusReasons = typeof reasonsByStatus;
export type SourceStatus = keyof SourceStatusReasons;
export type SourceReason = Exclude<
  SourceStatusReasons[SourceStatus][number],
  null
>;
/** Unavailable causes a trusted port or the core may report. "disabled" is
 * publish-only (main, initial observation) and is never a failure cause. */
export type UnavailableReason = Exclude<
  SourceStatusReasons["unavailable"][number],
  "disabled"
>;
export type CatalogFailureReason =
  | UnavailableReason
  | "capture-locked"
  | SourceStatusReasons["interrupted"][number];

export type SourceState = {
  [Status in SourceStatus]: {
    source: Source;
    status: Status;
    reason: SourceStatusReasons[Status][number];
    revision: number;
  };
}[SourceStatus];

/** The Claude row is unchanged: an opaque key, a short label, time, archive. */
export interface ClaudeCatalogRow {
  key: string;
  displayLabel: string;
  updatedAt: string | null;
  archived: Archived;
}

/**
 * Codex rows add a native-evidence classification. "session" means a non
 * sub-agent thread whose fork status is unproven (never "independent root");
 * "unknown" covers contradictions, self references, cycles and unrecognized
 * sources. parentKey is an opaque key for a loaded or reserved parent and is
 * never the vendor's thread id.
 */
export const CODEX_ROW_KINDS = ["session", "fork", "child", "unknown"] as const;
export type CodexRowKind = (typeof CODEX_ROW_KINDS)[number];
export const CODEX_ROW_RELATIONS = [
  "none",
  "forked-from",
  "parent",
  "parent-unknown",
] as const;
export type CodexRowRelation = (typeof CODEX_ROW_RELATIONS)[number];

export interface CodexCatalogRow extends ClaudeCatalogRow {
  kind: CodexRowKind;
  relation: CodexRowRelation;
  parentKey: string | null;
}

export type CatalogRow = ClaudeCatalogRow | CodexCatalogRow;

/** Each page balances its raw rows against excluded, duplicate and visible rows. */
export interface CatalogCoverage {
  pageRawCount: number;
  pageExcludedCount: number;
  pageDuplicateCount: number;
  totalScannedPages: number;
  totalScannedRawRows: number;
  totalVisible: number;
}

export interface CatalogPage {
  viewId: string;
  state: SourceState;
  rows: CatalogRow[];
  observedAt: string | null;
  continuation: string | null;
  coverage: CatalogCoverage;
}

export interface OpenCatalog {
  projectId: string;
  n: number;
}

export interface CloseCatalog {
  n: number;
}

export interface CatalogTarget {
  viewId: string;
  source: Source;
}

export type ReadCatalog = CatalogTarget &
  ({ mode: "refresh" } | { mode: "next"; continuation: string });
export interface CatalogInvalidation extends CatalogTarget {
  state: SourceState;
}

export interface OpenCatalogOutcome {
  viewId: string;
  sources: SourceState[];
}

export interface GrantCatalogOutcome {
  granted: boolean;
  state: SourceState;
}

export interface RevokeCatalogOutcome {
  state: SourceState;
}

/** The IPC adapter must also enforce argument count and document ownership. */
export interface CatalogAPI {
  openCatalog(input: OpenCatalog): R<OpenCatalogOutcome>;
  closeCatalog(input: CloseCatalog): R<null>;
  grantCatalogSource(input: CatalogTarget): R<GrantCatalogOutcome>;
  revokeCatalogSource(input: CatalogTarget): R<RevokeCatalogOutcome>;
  readCatalog(input: ReadCatalog): R<CatalogPage>;
  onCatalogInvalidated(
    listener: (notice: CatalogInvalidation) => void,
  ): () => void;
}

// The accepted UUID grammar matches the foundation project's identifier validator.
const uuidPattern =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/i;

export function isCatalogUuid(value: unknown): value is string {
  return (
    typeof value === "string" && value.length === 36 && uuidPattern.test(value)
  );
}

function isSource(value: unknown): value is Source {
  return CATALOG_SOURCES.some((source) => source === value);
}

function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function catalogFailureReason(reason: unknown): CatalogFailureReason {
  if (reason === "capture-locked") return reason;
  return (
    reasonsByStatus.unavailable.find(
      (entry): entry is UnavailableReason =>
        entry !== "disabled" && entry === reason,
    ) ??
    reasonsByStatus.interrupted.find((entry) => entry === reason) ??
    "source-error"
  );
}

/** Snapshot only the allowed flat fields and avoid getters or coercion. */
export function readCatalogFields<Key extends string>(
  input: unknown,
  keys: readonly Key[],
): Record<Key, unknown> | undefined {
  if (input === null || typeof input !== "object") return;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return;
  if (Reflect.ownKeys(input).length !== keys.length) return;

  const record = Object.create(null) as Record<Key, unknown>;
  for (const key of keys) {
    const property = Object.getOwnPropertyDescriptor(input, key);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) return;
    record[key] = property.value;
  }
  return record;
}

function validate<T>(parse: () => T | undefined): Result<T> {
  try {
    const value = parse();
    if (value !== undefined) return { ok: true, value };
  } catch {
    // Untrusted direct calls may contain Proxy traps. Return no echoed input.
  }
  return {
    ok: false,
    error: { code: "VALIDATION_ERROR", message: "会话目录请求格式无效。" },
  };
}

const targetKeys = ["viewId", "source"];

function parseTarget(
  record: Record<string, unknown>,
): CatalogTarget | undefined {
  const { viewId, source } = record;
  if (isCatalogUuid(viewId) && isSource(source)) {
    return { viewId: viewId.toLowerCase(), source };
  }
}

export function validateOpenCatalog(input: unknown): Result<OpenCatalog> {
  return validate(() => {
    const record = readCatalogFields(input, ["projectId", "n"]);
    if (record && isCatalogUuid(record.projectId) && isSequence(record.n)) {
      return { projectId: record.projectId.toLowerCase(), n: record.n };
    }
  });
}

export function validateCloseCatalog(input: unknown): Result<CloseCatalog> {
  return validate(() => {
    const record = readCatalogFields(input, ["n"]);
    if (record && isSequence(record.n)) return { n: record.n };
  });
}

export function validateCatalogTarget(input: unknown): Result<CatalogTarget> {
  return validate(() => {
    const record = readCatalogFields(input, targetKeys);
    return record && parseTarget(record);
  });
}

export function validateReadCatalog(input: unknown): Result<ReadCatalog> {
  return validate(() => {
    const refresh = readCatalogFields(input, [...targetKeys, "mode"]);
    if (refresh?.mode === "refresh") {
      const target = parseTarget(refresh);
      return target && { ...target, mode: "refresh" };
    }
    const next = readCatalogFields(input, [
      ...targetKeys,
      "mode",
      "continuation",
    ]);
    if (next?.mode === "next" && isCatalogUuid(next.continuation)) {
      const target = parseTarget(next);
      return (
        target && {
          ...target,
          mode: "next",
          continuation: next.continuation.toLowerCase(),
        }
      );
    }
  });
}

const claudeRowKeys = ["key", "displayLabel", "updatedAt", "archived"];
const codexRowKeys = [...claudeRowKeys, "kind", "relation", "parentKey"];
// The catalog labels rows as "<first 8 hex of the id> · <ordinal>". Only this
// prefix of a native id may be shown; a complete id never matches.
const displayLabelPattern = /^[0-9a-f]{8} · [1-9][0-9]{0,5}$/;

/** Allowed (kind, relation, has parent key) triples for a Codex row. */
const codexRelations: ReadonlyArray<
  readonly [CodexRowKind, CodexRowRelation, boolean]
> = [
  ["session", "none", false],
  ["fork", "forked-from", true],
  ["child", "parent", true],
  ["child", "parent-unknown", false],
  ["unknown", "parent-unknown", false],
];

export function isCatalogTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 27 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

/**
 * Strict per-source row DTO check for any consumer of published pages. A
 * Claude row must have exactly its four original fields. A Codex row must have
 * exactly seven, a lane-derived archive value, a time, and a coherent
 * classification. Other sources publish no rows.
 */
export function validateCatalogRow(
  input: unknown,
  source: Source,
): Result<CatalogRow> {
  return validate<CatalogRow>(() => {
    if (source !== "claude-code" && source !== "codex") return;
    const record = readCatalogFields(
      input,
      source === "codex" ? codexRowKeys : claudeRowKeys,
    );
    if (!record) return;
    const { key, displayLabel, updatedAt, archived } = record;
    if (
      !isCatalogUuid(key) ||
      typeof displayLabel !== "string" ||
      !displayLabelPattern.test(displayLabel) ||
      (archived !== "yes" && archived !== "no" && archived !== "unknown") ||
      (updatedAt !== null && !isCatalogTimestamp(updatedAt))
    )
      return;
    const base: ClaudeCatalogRow = { key, displayLabel, updatedAt, archived };
    if (source === "claude-code") return base;

    const { kind, relation, parentKey } = record;
    if (updatedAt === null || archived === "unknown") return;
    // UUID syntax is case-insensitive, so a self edge is also rejected when the
    // two spellings differ only in letter case. This tightens only the self
    // check; key casing is otherwise accepted as before.
    if (
      parentKey !== null &&
      (!isCatalogUuid(parentKey) ||
        parentKey.toLowerCase() === key.toLowerCase())
    )
      return;
    const allowed = codexRelations.find(
      ([k, r, hasParent]) =>
        k === kind && r === relation && hasParent === (parentKey !== null),
    );
    if (!allowed) return;
    return { ...base, kind: allowed[0], relation: allowed[1], parentKey };
  });
}

export function validateCatalogInvalidation(
  input: unknown,
): Result<CatalogInvalidation> {
  return validate(() => {
    const record = readCatalogFields(input, [...targetKeys, "state"]);
    if (!record) return;
    const target = parseTarget(record);
    const state = readCatalogFields(record.state, [
      "source",
      "status",
      "reason",
      "revision",
    ]);
    if (!target || !state || state.source !== target.source) return;
    const { status, reason, revision } = state;
    if (
      typeof status !== "string" ||
      !Object.hasOwn(reasonsByStatus, status) ||
      !isSequence(revision)
    )
      return;
    const statusKey = status as SourceStatus;
    if (!reasonsByStatus[statusKey].some((allowed) => allowed === reason))
      return;
    // The table checked the status/reason pair. Construct a new public snapshot.
    return {
      ...target,
      state: { source: target.source, status, reason, revision } as SourceState,
    };
  });
}
