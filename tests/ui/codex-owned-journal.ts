/**
 * Strict readers for the synthetic Codex acceptance's own evidence (P3 R1/R2,
 * review I5/I5b). No process table is consulted anywhere.
 *
 * - readJsonLines: "missing" only for ENOENT (never created). An existing
 *   empty file, a final line without newline, any other read error, a
 *   directory, a malformed line or a non-object line is "invalid".
 * - summarizeOwnedChildren: interprets the journal written by main's
 *   synthetic launcher (src/main/codex-catalog-mode.ts). Each launch is one
 *   contiguous block that starts with its own construct line (n = 1, the
 *   launch id as `run`, the bound test run as `testRun`). Compare both with
 *   the runner's trusted run and complete ordered launch list on every read.
 *   Within a launch the line counter n has no gaps and spawn sequence
 *   numbers start at 1 without
 *   gaps, every event carries exactly its fields, an exit has a lawful
 *   terminal state (an integer code and no signal, or no code and a signal),
 *   and spawn-error may settle only a spawn that never had a PID. Anything
 *   else makes the journal unprovable (undefined): an omitted complete event
 *   pair shows up as a gap, an empty journal proves nothing.
 * - OwnedJournalObserver: remembers the exact text it has already seen. A
 *   later read must keep that history as a prefix; a seen journal that
 *   disappears, empties, shrinks or is rewritten is INVALID, permanently.
 *   ENOENT is "missing" only before the first sighting and when the expected
 *   launch list is empty (a disabled construct never creates the file).
 */
import { readFile } from "node:fs/promises";

export type JsonLines =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; text: string; entries: Record<string, unknown>[] };

export async function readJsonLines(path: string): Promise<JsonLines> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { status: "missing" }
      : { status: "invalid" };
  }
  // An existing file must hold at least one complete line.
  if (text.length === 0 || !text.endsWith("\n")) return { status: "invalid" };
  const entries: Record<string, unknown>[] = [];
  for (const line of text.slice(0, -1).split("\n")) {
    try {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value))
        return { status: "invalid" };
      entries.push(value as Record<string, unknown>);
    } catch {
      return { status: "invalid" };
    }
  }
  return { status: "ok", text, entries };
}

export interface RunSummary {
  spawned: number;
  exited: number;
  unexited: number;
  signals: (string | null)[];
  launches: string[];
}

export interface OwnedChildren extends RunSummary {
  runs: number;
  /** Per launch id, in journal order. */
  perRun: Record<string, RunSummary>;
}

const fields = {
  construct: ["n", "event", "run", "testRun"],
  spawn: ["n", "event", "run", "seq", "launch", "pid"],
  exit: ["n", "event", "run", "seq", "code", "signal"],
  "spawn-error": ["n", "event", "run", "seq"],
} as const;

const exactKeys = (entry: Record<string, unknown>, keys: readonly string[]) => {
  const own = Object.keys(entry);
  return own.length === keys.length && keys.every((key) => own.includes(key));
};
const positiveInteger = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const nonEmpty = (value: unknown) =>
  typeof value === "string" && value.length > 0;

export function summarizeOwnedChildren(
  entries: readonly Record<string, unknown>[],
  expected: { runId: string | null; launchIds: readonly string[] },
): OwnedChildren | undefined {
  if (entries.length === 0) return undefined;
  const perRun: Record<string, RunSummary> = {};
  const seen = new Set<string>();
  let current: string | undefined;
  let nextN = 0;
  // seq -> { hadPid, settled } for the current launch
  let children = new Map<number, { hadPid: boolean; settled: boolean }>();
  for (const entry of entries) {
    const event = entry.event;
    if (
      typeof event !== "string" ||
      !Object.hasOwn(fields, event) ||
      !exactKeys(entry, fields[event as keyof typeof fields]) ||
      !nonEmpty(entry.run)
    )
      return undefined;
    const run = entry.run as string;
    if (event === "construct") {
      if (
        entry.n !== 1 ||
        seen.has(run) ||
        expected.runId === null ||
        entry.testRun !== expected.runId ||
        run !== expected.launchIds[seen.size]
      )
        return undefined;
      seen.add(run);
      current = run;
      nextN = 2;
      children = new Map();
      perRun[run] = {
        spawned: 0,
        exited: 0,
        unexited: 0,
        signals: [],
        launches: [],
      };
      continue;
    }
    // Lines of a launch are contiguous and numbered without gaps.
    if (run !== current || entry.n !== nextN) return undefined;
    nextN++;
    const summary = perRun[run]!;
    const seq = entry.seq;
    if (!positiveInteger(seq)) return undefined;
    if (event === "spawn") {
      if (seq !== children.size + 1) return undefined;
      if (entry.launch !== "preflight" && entry.launch !== "server")
        return undefined;
      if (entry.pid !== null && !positiveInteger(entry.pid)) return undefined;
      children.set(seq as number, {
        hadPid: entry.pid !== null,
        settled: false,
      });
      summary.spawned++;
      summary.launches.push(entry.launch);
      continue;
    }
    const child = children.get(seq as number);
    if (!child || child.settled) return undefined;
    if (event === "spawn-error") {
      // Only a spawn that never had a process can end without an exit.
      if (child.hadPid) return undefined;
    } else {
      const { code, signal } = entry;
      const lawful =
        (typeof code === "number" &&
          Number.isInteger(code) &&
          signal === null) ||
        (code === null && nonEmpty(signal));
      if (!lawful) return undefined;
      summary.signals.push(signal as string | null);
    }
    child.settled = true;
    summary.exited++;
  }
  if (seen.size !== expected.launchIds.length) return undefined;
  const all = Object.values(perRun);
  for (const summary of all)
    summary.unexited = summary.spawned - summary.exited;
  return {
    runs: all.length,
    perRun,
    spawned: all.reduce((total, summary) => total + summary.spawned, 0),
    exited: all.reduce((total, summary) => total + summary.exited, 0),
    unexited: all.reduce((total, summary) => total + summary.unexited, 0),
    signals: all.flatMap((summary) => summary.signals),
    launches: all.flatMap((summary) => summary.launches),
  };
}

export type ObservedJournal =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; summary: OwnedChildren };

/** Reads the journal while keeping its already seen history (see header). */
export class OwnedJournalObserver {
  #seen: string | null = null;
  #invalid = false;

  // Use fields because the runner loads this TypeScript with Node's type stripping.
  readonly #path: string;
  readonly #runId: string | null;

  constructor(path: string, runId: string | null) {
    this.#path = path;
    this.#runId = runId;
  }

  async read(expected: {
    launchIds: readonly string[];
  }): Promise<ObservedJournal> {
    if (this.#invalid) return { status: "invalid" };
    const read = await readJsonLines(this.#path);
    if (
      read.status === "missing" &&
      this.#seen === null &&
      expected.launchIds.length === 0
    )
      return { status: "missing" };
    const summary =
      read.status === "ok" &&
      (this.#seen === null || read.text.startsWith(this.#seen))
        ? summarizeOwnedChildren(read.entries, {
            runId: this.#runId,
            launchIds: expected.launchIds,
          })
        : undefined;
    if (read.status !== "ok" || !summary) {
      this.#invalid = true;
      return { status: "invalid" };
    }
    this.#seen = read.text;
    return { status: "ok", summary };
  }
}
