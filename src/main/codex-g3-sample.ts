/**
 * The private G3 sample contract (P3 R1, review I1/I2), shared verbatim by
 * the G3 runner (tests/ui, run by Node type stripping) and the Electron main
 * process. Keeping one implementation prevents the two checks from drifting.
 *
 * Responsibility: read one small owner-only file and return its exact bytes'
 * SHA-256 together with a validated, frozen sample set, or undefined. The
 * runner validates before it touches any profile metadata, creates evidence
 * or launches the app; main re-validates the same path independently and
 * accepts it only if the SHA-256 equals the one the runner bound, so a file
 * swapped in between is refused.
 *
 * Contract (any doubt rejects the whole file; no error text, path or content
 * is ever returned):
 * - regular file opened without following a link, owned by the current uid,
 *   permission bits exactly 0600, at most 4 KiB, valid UTF-8;
 * - strict JSON: duplicate keys at any depth, trailing data, nesting deeper
 *   than four levels or non-JSON syntax are rejected (JSON.parse would keep
 *   the last duplicate silently);
 * - top level exactly {format, version, projectPath, samples}; projectPath an
 *   existing directory already spelled canonically; 1–8 samples, each exactly
 *   {threadId, updatedAt, archived, kind} with a UUID, a canonical UTC ISO
 *   time, archived yes|no and a known kind; no thread id twice (any case).
 * There is no approval, profile, binary, command or signature field: those
 * are fixed by the product, and approval happens only in the native sheet.
 *
 * Dependencies: Node built-ins and the pure shared catalog validators only,
 * imported with explicit .ts paths so the runner can load this file directly.
 */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import { isCatalogTimestamp, isCatalogUuid } from "../shared/catalog.ts";

export const CODEX_G3_SAMPLE_FORMAT = "agent-workbench-codex-g3-sample";
const maxSampleBytes = 4096;
const maxDepth = 4;

/** One independently obtained native sample the G3 runner compares. */
export interface CodexG3Sample {
  readonly threadId: string;
  readonly updatedAt: string;
  readonly archived: "yes" | "no";
  readonly kind: "session" | "fork" | "child" | "unknown";
}

export interface CodexG3Spec {
  /** The one approved project; other projects are refused in this construct. */
  readonly projectPath: string;
  readonly samples: readonly CodexG3Sample[];
}

/** A validated sample together with the SHA-256 of the exact bytes read. */
export interface BoundCodexG3Spec {
  readonly sha256: string;
  readonly spec: CodexG3Spec;
}

const kinds = ["session", "fork", "child", "unknown"] as const;

/**
 * Strict JSON for small private files. Objects get a null prototype, so a
 * "__proto__" key is an ordinary own property. Returns undefined on any
 * syntax error, duplicate key, trailing data or excessive nesting.
 */
export function parseStrictJson(text: string): unknown {
  let index = 0;
  const fail = (): never => {
    throw new SyntaxError("strict-json");
  };
  const skip = () => {
    while (index < text.length && " \t\n\r".includes(text[index]!)) index++;
  };
  const string = (): string => {
    const start = index;
    index++; // opening quote
    while (index < text.length) {
      const char = text[index]!;
      if (char === '"') {
        index++;
        // JSON.parse decodes the already delimited token exactly.
        const decoded: unknown = JSON.parse(text.slice(start, index));
        return typeof decoded === "string" ? decoded : fail();
      }
      if (char === "\\") index++;
      else if (char < " ") fail();
      index++;
    }
    return fail();
  };
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const parse = (depth: number): unknown => {
    if (depth > maxDepth) fail();
    skip();
    const char = text[index];
    if (char === "{") {
      index++;
      const record = Object.create(null) as Record<string, unknown>;
      skip();
      if (text[index] === "}") {
        index++;
        return record;
      }
      for (;;) {
        skip();
        if (text[index] !== '"') fail();
        const key = string();
        if (Object.hasOwn(record, key)) fail();
        skip();
        if (text[index] !== ":") fail();
        index++;
        record[key] = parse(depth + 1);
        skip();
        if (text[index] === ",") {
          index++;
          continue;
        }
        if (text[index] === "}") {
          index++;
          return record;
        }
        fail();
      }
    }
    if (char === "[") {
      index++;
      const list: unknown[] = [];
      skip();
      if (text[index] === "]") {
        index++;
        return list;
      }
      for (;;) {
        list.push(parse(depth + 1));
        skip();
        if (text[index] === ",") {
          index++;
          continue;
        }
        if (text[index] === "]") {
          index++;
          return list;
        }
        fail();
      }
    }
    if (char === '"') return string();
    for (const [word, value] of [
      ["true", true],
      ["false", false],
      ["null", null],
    ] as const) {
      if (text.startsWith(word, index)) {
        index += word.length;
        return value;
      }
    }
    number.lastIndex = index;
    const match = number.exec(text);
    if (!match) return fail();
    index += match[0].length;
    return Number(match[0]);
  };
  try {
    const value = parse(1);
    skip();
    return index === text.length ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Own enumerable data fields exactly equal to `keys` (plain/null object). */
function exactRecord(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return undefined;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const own = Object.keys(input);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key)))
    return undefined;
  return input as Record<string, unknown>;
}

/** Absolute, normalized, not "/", no trailing "/", and its own realpath. */
async function canonicalDirectory(value: unknown): Promise<string | undefined> {
  if (
    typeof value !== "string" ||
    value.length < 2 ||
    !isAbsolute(value) ||
    normalize(value) !== value ||
    value.endsWith("/")
  )
    return undefined;
  try {
    if ((await realpath(value)) !== value) return undefined;
    return (await lstat(value)).isDirectory() ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Validate a parsed value against the exact contract (projectPath async). */
async function validate(input: unknown): Promise<CodexG3Spec | undefined> {
  const record = exactRecord(input, [
    "format",
    "version",
    "projectPath",
    "samples",
  ]);
  if (
    !record ||
    record.format !== CODEX_G3_SAMPLE_FORMAT ||
    record.version !== 1 ||
    !Array.isArray(record.samples) ||
    record.samples.length < 1 ||
    record.samples.length > 8
  )
    return undefined;
  const samples: CodexG3Sample[] = [];
  const seen = new Set<string>();
  for (const entry of record.samples as unknown[]) {
    const sample = exactRecord(entry, [
      "threadId",
      "updatedAt",
      "archived",
      "kind",
    ]);
    if (
      !sample ||
      !isCatalogUuid(sample.threadId) ||
      !isCatalogTimestamp(sample.updatedAt) ||
      (sample.archived !== "yes" && sample.archived !== "no") ||
      !kinds.some((kind) => kind === sample.kind)
    )
      return undefined;
    const threadId = (sample.threadId as string).toLowerCase();
    // A repeated sample could be counted twice against one visible row.
    if (seen.has(threadId)) return undefined;
    seen.add(threadId);
    samples.push(
      Object.freeze({
        threadId,
        updatedAt: sample.updatedAt as string,
        archived: sample.archived,
        kind: sample.kind as CodexG3Sample["kind"],
      }),
    );
  }
  const projectPath = await canonicalDirectory(record.projectPath);
  if (!projectPath) return undefined;
  return Object.freeze({ projectPath, samples: Object.freeze(samples) });
}

/**
 * Read, bind and validate the private sample file. With `expectedSha256`
 * the exact bytes must hash to that value (main uses the runner's binding).
 */
export async function readCodexG3Spec(
  path: string,
  expectedSha256?: string,
): Promise<BoundCodexG3Spec | undefined> {
  if (!isAbsolute(path)) return undefined;
  let bytes: Buffer;
  try {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const metadata = await file.stat();
      if (
        !metadata.isFile() ||
        metadata.uid !== process.getuid?.() ||
        (metadata.mode & 0o7777) !== 0o600 ||
        metadata.size > maxSampleBytes
      )
        return undefined;
      // Read one byte more than allowed so growth after stat is detected.
      const buffer = Buffer.alloc(maxSampleBytes + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > maxSampleBytes) return undefined;
      bytes = buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 !== undefined && expectedSha256 !== sha256)
    return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  const spec = await validate(parseStrictJson(text));
  return spec ? Object.freeze({ sha256, spec }) : undefined;
}
