/**
 * Strict readers for the synthetic acceptance's own evidence files (P3 R1,
 * review I5): a missing file is "missing" only for ENOENT, every other
 * problem is "invalid", and an owned child counts as exited only when the
 * parent recorded its real exit event.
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
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
  dir = undefined;
});

async function area() {
  dir = await realpath(await mkdtemp(join(tmpdir(), "aw-owned-journal-")));
  return dir;
}

const run = "11111111-1111-4111-8111-111111111111";
const line = (entry: object) => `${JSON.stringify(entry)}\n`;

it("distinguishes a missing file from an unreadable or malformed one", async () => {
  const d = await area();
  expect(await readJsonLines(join(d, "absent.jsonl"))).toEqual({
    status: "missing",
  });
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
  // A directory in place of the file is not "missing".
  expect(await readJsonLines(d)).toEqual({ status: "invalid" });
  const good = join(d, "good.jsonl");
  await writeFile(good, line({ a: 1 }) + line({ b: 2 }));
  expect(await readJsonLines(good)).toEqual({
    status: "ok",
    entries: [{ a: 1 }, { b: 2 }],
  });
});

it("counts an owned child as exited only after its recorded exit", () => {
  const entries = [
    { event: "construct", run },
    { event: "spawn", run, seq: 1, launch: "preflight", pid: 10 },
    { event: "exit", run, seq: 1, code: 0, signal: null },
    { event: "spawn", run, seq: 2, launch: "server", pid: 11 },
  ];
  expect(summarizeOwnedChildren(entries)).toEqual({
    runs: 1,
    spawned: 2,
    exited: 1,
    unexited: 1,
    signals: [null],
    launches: ["preflight", "server"],
  });
  expect(
    summarizeOwnedChildren([
      ...entries,
      { event: "exit", run, seq: 2, code: null, signal: "SIGKILL" },
    ]),
  ).toMatchObject({ exited: 2, unexited: 0, signals: [null, "SIGKILL"] });
  // A spawn failure without a process has nothing left running.
  expect(
    summarizeOwnedChildren([
      { event: "construct", run },
      { event: "spawn", run, seq: 1, launch: "server", pid: null },
      { event: "spawn-error", run, seq: 1 },
    ]),
  ).toMatchObject({ spawned: 1, exited: 1, unexited: 0 });
});

it("rejects journals whose order or identity cannot be trusted", () => {
  for (const entries of [
    [{ event: "spawn", run, seq: 1, launch: "server", pid: 1 }],
    [
      { event: "construct", run },
      { event: "exit", run, seq: 1, code: 0, signal: null },
    ],
    [
      { event: "construct", run },
      { event: "spawn", run, seq: 1, launch: "server", pid: 1 },
      { event: "spawn", run, seq: 1, launch: "server", pid: 2 },
    ],
    [
      { event: "construct", run },
      { event: "spawn", run, seq: 1, launch: "server", pid: 1 },
      { event: "exit", run, seq: 1, code: 0, signal: null },
      { event: "exit", run, seq: 1, code: 0, signal: null },
    ],
    [
      { event: "construct", run },
      { event: "unknown", run },
    ],
    [
      { event: "construct", run },
      { event: "construct", run },
    ],
  ])
    expect(summarizeOwnedChildren(entries)).toBeUndefined();
});
