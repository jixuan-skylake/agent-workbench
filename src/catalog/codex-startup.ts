/**
 * Pure launch contract for the workbench's own Codex helper (V1.1 B1/B2).
 *
 * Responsibility: build the two allowed command lines (a short-lived strict
 * startup-config check and the stdio app-server), the closed whitelist
 * environment, the exact TOML encoding of the single sqlite_home override,
 * the parent-environment key check, and the bounded projection of the
 * startup-config output. No process, filesystem, network or clock access.
 *
 * Internal compatibility points (pinned 0.171.0-alpha.13 only, not stable
 * public API): `app-server --print-startup-config`, the
 * CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED marker, and the
 * startup-config JSON shape {appServerVersion, configRequirements}. Any
 * other version must be re-qualified before use.
 *
 * Boundaries:
 * - Both commands always carry --strict-config so an invalid local config
 *   fails instead of silently falling back to defaults (B1).
 * - Both carry the same eight shutdown overrides and one sqlite_home override
 *   equal to the verified default profile, so the index location cannot
 *   follow user/project config or CODEX_SQLITE_HOME (B2.1). Managed policy can
 *   still override it, which the startup-config projection detects.
 * - The environment is built from scratch: HOME, CODEX_HOME, TMPDIR,
 *   PATH=/usr/bin:/bin, LANG=C and the remote-control disable marker. No
 *   inherited variables, no CODEX_SQLITE_HOME, no RUST_LOG.
 * - The startup-config projection reads only the V1.1 policy fields and never
 *   touches model, instructions, identifiers or error text.
 */
import { isExactAbsoluteDirectory } from "./codex-protocol.js";

/** One-shot shutdown overrides accepted by the pinned binary in G1. Never use
 * the persistent `codex features disable`. */
export const CODEX_DISABLE_OVERRIDES = Object.freeze([
  "analytics.enabled=false",
  "otel.exporter=none",
  "otel.trace_exporter=none",
  "otel.metrics_exporter=none",
  "features.plugins=false",
  "features.hooks=false",
  "features.background_paginated_rollout_migration=false",
  "features.local_thread_store_compression=false",
] as const);

/** Feature keys that managed policy must not force on (V1.1 B2.2). */
const protectedFeatures = [
  "plugins",
  "hooks",
  "background_paginated_rollout_migration",
  "local_thread_store_compression",
] as const;

/** Parent variables that would move Codex away from the default profile. */
const forbiddenParentKeys = [
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "CODEX_THREAD_STORE",
] as const;

/** Startup-config stdout budget (V1.1 B2.2). */
export const MAX_STARTUP_CONFIG_BYTES = 256 * 1024;

const shortEscapes: Readonly<Record<number, string>> = {
  0x08: "\\b",
  0x09: "\\t",
  0x0a: "\\n",
  0x0c: "\\f",
  0x0d: "\\r",
  0x22: '\\"',
  0x5c: "\\\\",
};

/**
 * Encode a TOML 1.0 basic string. Quotation mark, backslash and every control
 * character U+0000–U+001F and U+007F are escaped (short forms where TOML has
 * them, otherwise \uXXXX); all other Unicode stays literal. A lone surrogate
 * cannot be represented as UTF-8 and is refused rather than replaced, because
 * Codex parses `-c` values as TOML and falls back to a raw string on error,
 * which would silently produce a different directory.
 */
export function tomlBasicString(value: string): string {
  if (!value.isWellFormed()) throw new RangeError("Invalid UTF-16 string.");
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    const short = shortEscapes[code];
    if (short) out += short;
    else if (code < 0x20 || code === 0x7f)
      out += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
    else out += char;
  }
  return `${out}"`;
}

/** The nine `-c` flags shared by both commands. */
function overrideFlags(sqliteHome: string): string[] {
  if (!isExactAbsoluteDirectory(sqliteHome))
    throw new RangeError("Invalid sqlite_home.");
  return [
    ...CODEX_DISABLE_OVERRIDES.flatMap((clause) => ["-c", clause]),
    "-c",
    `sqlite_home=${tomlBasicString(sqliteHome)}`,
  ];
}

/** The stdio app-server command (after the executable). Never includes
 * --remote-control, listeners other than stdio, or analytics defaults. */
export function codexServerArgv(sqliteHome: string): string[] {
  return [
    "app-server",
    "--listen",
    "stdio://",
    "--strict-config",
    ...overrideFlags(sqliteHome),
  ];
}

/** The short-lived strict startup-config check run before every server. It
 * takes no listen/stdio/sign-out/client-info options. */
export function codexPreflightArgv(sqliteHome: string): string[] {
  return [
    "app-server",
    "--print-startup-config",
    "--strict-config",
    ...overrideFlags(sqliteHome),
  ];
}

/** Closed whitelist environment for both owned processes. */
export function codexHelperEnv(input: {
  home: string;
  codexHome: string;
  tmpdir: string;
}): Record<string, string> {
  const env = Object.create(null) as Record<string, string>;
  env.HOME = input.home;
  env.CODEX_HOME = input.codexHome;
  env.TMPDIR = input.tmpdir;
  env.PATH = "/usr/bin:/bin";
  env.LANG = "C";
  env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED = "1";
  return env;
}

/** True if the parent environment names an alternative Codex location. Only
 * key presence is checked; values are never read (they may be paths). */
export function hasForbiddenParentEnv(environment: object): boolean {
  return forbiddenParentKeys.some((key) => Object.hasOwn(environment, key));
}

/** Result of the startup-config check. requirements is null when no managed
 * requirements apply; otherwise only remote-control policy and whether a
 * managed log directory exists are kept (for the consent disclosure). */
export type StartupConfigProjection =
  | { ok: false }
  | {
      ok: true;
      requirements: null | {
        allowRemoteControl: boolean | null;
        logDirPresent: boolean;
      };
    };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Project the startup-config stdout. The byte budget is enforced before any
 * decoding; the output must be exactly one newline-terminated UTF-8 JSON
 * object. Rejected (ok:false, which the caller maps to scope-unverified and
 * then starts no server): a top-level error, another version, a missing
 * requirements wrapper, any missing policy field, a managed sqliteHome other
 * than the fixed one, any protected feature forced to true or a non-boolean
 * feature value, a managed OTel configuration, or malformed remote-control /
 * log-directory values. Unknown fields are never accessed.
 */
export function projectStartupConfig(
  stdout: Uint8Array,
  expected: { version: string; sqliteHome: string },
): StartupConfigProjection {
  const rejected = { ok: false } as const;
  try {
    if (stdout.byteLength > MAX_STARTUP_CONFIG_BYTES) return rejected;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(stdout);
    if (!text.endsWith("\n") || text.indexOf("\n") !== text.length - 1)
      return rejected;
    const value: unknown = JSON.parse(text);
    if (!isPlainObject(value) || Object.hasOwn(value, "error")) return rejected;
    if (value.appServerVersion !== expected.version) return rejected;
    const wrapper = value.configRequirements;
    if (!isPlainObject(wrapper) || !Object.hasOwn(wrapper, "requirements"))
      return rejected;
    const requirements = wrapper.requirements;
    if (requirements === null) return { ok: true, requirements: null };
    if (!isPlainObject(requirements)) return rejected;
    const fields = [
      "sqliteHome",
      "featureRequirements",
      "otel",
      "allowRemoteControl",
      "logDir",
    ];
    if (!fields.every((field) => Object.hasOwn(requirements, field)))
      return rejected;
    const {
      sqliteHome,
      featureRequirements,
      otel,
      allowRemoteControl,
      logDir,
    } = requirements;
    if (sqliteHome !== null && sqliteHome !== expected.sqliteHome)
      return rejected;
    if (featureRequirements !== null) {
      if (!isPlainObject(featureRequirements)) return rejected;
      if (
        !Object.values(featureRequirements).every(
          (setting) => typeof setting === "boolean",
        ) ||
        protectedFeatures.some((key) => featureRequirements[key] === true)
      )
        return rejected;
    }
    if (otel !== null) return rejected;
    if (allowRemoteControl !== null && typeof allowRemoteControl !== "boolean")
      return rejected;
    if (logDir !== null && (typeof logDir !== "string" || logDir.length === 0))
      return rejected;
    return {
      ok: true,
      requirements: { allowRemoteControl, logDirPresent: logDir !== null },
    };
  } catch {
    return rejected;
  }
}
