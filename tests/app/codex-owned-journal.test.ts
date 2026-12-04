/**
 * Strict readers for the synthetic acceptance's own evidence (P3 R1/R2,
 * review I5b). A missing file is "missing" only for ENOENT; an empty file, a
 * partial line or any other problem is "invalid". The owned-children journal
 * must prove every launch: one construct line per launch with n=1, a line
 * counter n without gaps, spawn sequence numbers from 1 without gaps, exact
 * fields per event, a lawful terminal state for every exit, and spawn-error
 * only for a spawn that never had a PID.
 */
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  readJsonLines,
  summarizeOwnedChildren,
} from "../ui/codex-owned-journal.ts";

let dir: string | undefined;
afterEach(async () => {
  if (dir) {
    await chmod(join(dir, "locked.jsonl"), 0o600).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
  dir = undefined;
});

async function area() {
  dir = await realpath(await mkdtemp(join(tmpdir(), "aw-owned-journal-")));
  return dir;
}

const run = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const testRun = "33333333-3333-4333-8333-333333333333";
const summarize = (
  entries: readonly Record<string, unknown>[],
  launchIds: readonly string[] = [run],
) => summarizeOwnedChildren(entries, { runId: testRun, launchIds });

const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const construct = (r = run) => ({ n: 1, event: "construct", run: r, testRun });
const spawn = (
  n: number,
  seq: number,
  pid: number | null = 100 + seq,
  r = run,
) => ({
  n,
  event: "spawn",
  run: r,
  seq,
  launch: seq % 2 === 1 ? "preflight" : "server",
  pid,
});
const exit = (
  n: number,
  seq: number,
  code: number | null = 0,
  signal: string | null = null,
  r = run,
) => ({ n, event: "exit", run: r, seq, code, signal });

it("distinguishes a missing file from an empty, partial, unreadable or malformed one", async () => {
  const d = await area();
  expect(await readJsonLines(join(d, "absent.jsonl"))).toEqual({
    status: "missing",
  });
  // An existing empty file is a truncation, never "nothing happened".
  const empty = join(d, "empty.jsonl");
  await writeFile(empty, "");
  expect(await readJsonLines(empty)).toEqual({ status: "invalid" });
  const partial = join(d, "partial.jsonl");
  await writeFile(partial, `${line(construct())}{"n":2`);
  expect(await readJsonLines(partial)).toEqual({ status: "invalid" });
  const bad = join(d, "bad.jsonl");
  await writeFile(bad, '{"a":1}\n{not json\n');
  expect(await readJsonLines(bad)).toEqual({ status: "invalid" });
  const scalar = join(d, "scalar.jsonl");
  await writeFile(scalar, "1\n");
  expect(await readJsonLines(scalar)).toEqual({ status: "invalid" });
  const locked = join(d, "locked.jsonl");
  await writeFile(locked, line({ a: 1 }));
  await chmod(locked, 0o000);
  expect(await readJsonLines(locked)).toEqual({ status: "invalid" });
  expect(await readJsonLines(d)).toEqual({ status: "invalid" });
  const good = join(d, "good.jsonl");
  await writeFile(good, line({ a: 1 }) + line({ b: 2 }));
  expect(await readJsonLines(good)).toMatchObject({
    status: "ok",
    entries: [{ a: 1 }, { b: 2 }],
  });
});

it("counts an owned child as exited only after its recorded terminal state", () => {
  const entries = [construct(), spawn(2, 1), exit(3, 1), spawn(4, 2)];
  expect(summarize(entries)).toMatchObject({
    runs: 1,
    spawned: 2,
    exited: 1,
    unexited: 1,
    signals: [null],
    launches: ["preflight", "server"],
  });
  const settled = summarize([...entries, exit(5, 2, null, "SIGKILL")]);
  expect(settled).toMatchObject({ exited: 2, unexited: 0 });
  expect(settled!.signals).toEqual([null, "SIGKILL"]);
  expect(settled!.perRun[run]).toMatchObject({ spawned: 2, unexited: 0 });
  // A spawn that never had a PID may settle with spawn-error.
  expect(
    summarize([
      construct(),
      spawn(2, 1, null),
      { n: 3, event: "spawn-error", run, seq: 1 },
    ]),
  ).toMatchObject({ spawned: 1, exited: 1, unexited: 0 });
  // Two launches, one after the other.
  expect(
    summarize(
      [
        construct(),
        spawn(2, 1),
        exit(3, 1),
        construct(other),
        spawn(2, 1, 7, other),
        exit(3, 1, 0, null, other),
      ],
      [run, other],
    ),
  ).toMatchObject({ runs: 2, spawned: 2, unexited: 0 });
});

it("rejects journals that cannot prove every launch and terminal state", () => {
  const cases: Array<[string, Record<string, unknown>[], string[]?]> = [
    ["empty journal", []],
    ["no construct", [spawn(1, 1)]],
    ["construct not first", [{ ...construct(), n: 2 }]],
    ["exit before spawn", [construct(), exit(2, 1)]],
    // A spawn that had a PID needs a real exit; spawn-error cannot settle it.
    [
      "spawn-error after PID",
      [
        construct(),
        spawn(2, 1, 123),
        { n: 3, event: "spawn-error", run, seq: 1 },
      ],
    ],
    [
      "exit without code",
      [
        construct(),
        spawn(2, 1),
        { n: 3, event: "exit", run, seq: 1, signal: null },
      ],
    ],
    [
      "exit with neither code nor signal",
      [construct(), spawn(2, 1), exit(3, 1, null, null)],
    ],
    [
      "exit with both code and signal",
      [construct(), spawn(2, 1), exit(3, 1, 1, "SIGTERM")],
    ],
    [
      "exit with a fractional code",
      [construct(), spawn(2, 1), exit(3, 1, 1.5, null)],
    ],
    ["sequence starting at 3", [construct(), spawn(2, 3), exit(3, 3)]],
    ["sequence gap", [construct(), spawn(2, 1), exit(3, 1), spawn(4, 3)]],
    // A complete omitted pair leaves a gap in the line counter.
    ["line counter gap", [construct(), spawn(2, 1), exit(3, 1), spawn(6, 2)]],
    ["repeated spawn", [construct(), spawn(2, 1), spawn(3, 1)]],
    ["repeated exit", [construct(), spawn(2, 1), exit(3, 1), exit(4, 1)]],
    ["unknown event", [construct(), { n: 2, event: "other", run }]],
    ["repeated construct", [construct(), construct()]],
    ["extra field", [construct(), { ...spawn(2, 1), extra: true }]],
    [
      "missing field",
      [construct(), { n: 2, event: "spawn", run, seq: 1, pid: 1 }],
    ],
    ["zero pid", [construct(), spawn(2, 1, 0)]],
    [
      "interleaved launches",
      [construct(), spawn(2, 1), construct(other), exit(3, 1)],
      [run, other],
    ],
    ["construct without test run", [{ n: 1, event: "construct", run }]],
  ];
  for (const [name, entries, launchIds] of cases)
    expect(summarize(entries, launchIds), name).toBeUndefined();
});
