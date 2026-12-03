/**
 * Strict readers for the synthetic Codex acceptance's own evidence (P3 R1,
 * review I5). No process table is consulted anywhere.
 *
 * - readJsonLines: "missing" only for ENOENT (the file was never created);
 *   any other read error, a directory, a malformed line or a non-object line
 *   is "invalid". Callers may treat "missing" as "nothing started" only where
 *   that is the expected state; "invalid" is always FAIL/UNKNOWN.
 * - summarizeOwnedChildren: interprets the journal written by main's
 *   synthetic launcher (src/main/codex-catalog-mode.ts). A child counts as
 *   exited only when the parent recorded its real `exit` event (or a spawn
 *   error with no process). An exit before its spawn, a repeated sequence
 *   number, an event outside a construct run or an unknown event makes the
 *   journal untrustworthy (undefined).
 */
import { readFile } from "node:fs/promises";

export type JsonLines =
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "ok"; entries: Record<string, unknown>[] };

export async function readJsonLines(path: string): Promise<JsonLines> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { status: "missing" }
      : { status: "invalid" };
  }
  const entries: Record<string, unknown>[] = [];
  const lines = text.split("\n");
  // A complete file ends with a newline; only that final empty piece is
  // allowed to be empty.
  if (lines.pop() !== "") return { status: "invalid" };
  for (const line of lines) {
    try {
      const value: unknown = JSON.parse(line);
      if (value === null || typeof value !== "object" || Array.isArray(value))
        return { status: "invalid" };
      entries.push(value as Record<string, unknown>);
    } catch {
      return { status: "invalid" };
    }
  }
  return { status: "ok", entries };
}

export interface OwnedChildren {
  runs: number;
  spawned: number;
  exited: number;
  unexited: number;
  /** Exit signals in exit order (null for a normal exit). */
  signals: (string | null)[];
  launches: string[];
}

export function summarizeOwnedChildren(
  entries: readonly Record<string, unknown>[],
): OwnedChildren | undefined {
  const runs = new Set<string>();
  const live = new Map<string, boolean>(); // run:seq -> exited
  const signals: (string | null)[] = [];
  const launches: string[] = [];
  for (const entry of entries) {
    const { event, run, seq } = entry;
    if (typeof run !== "string") return undefined;
    if (event === "construct") {
      if (runs.has(run)) return undefined;
      runs.add(run);
      continue;
    }
    if (!runs.has(run) || typeof seq !== "number") return undefined;
    const id = `${run}:${seq}`;
    if (event === "spawn") {
      if (live.has(id)) return undefined;
      if (entry.launch !== "preflight" && entry.launch !== "server")
        return undefined;
      live.set(id, false);
      launches.push(entry.launch);
      continue;
    }
    if (event === "exit" || event === "spawn-error") {
      if (live.get(id) !== false) return undefined;
      live.set(id, true);
      if (event === "exit") {
        const signal = entry.signal;
        if (signal !== null && typeof signal !== "string") return undefined;
        signals.push(signal);
      }
      continue;
    }
    return undefined;
  }
  const exited = [...live.values()].filter(Boolean).length;
  return {
    runs: runs.size,
    spawned: live.size,
    exited,
    unexited: live.size - exited,
    signals,
    launches,
  };
}
