/**
 * The journal observer remembers everything it has already seen (P3 R2,
 * review I5b): once read, the file must keep that exact history as a prefix.
 * Disappearing, shrinking, rewriting or losing lines is INVALID and never
 * resets to "no activity"; ENOENT counts as "not created" only before the
 * first sighting and only where the caller expects it.
 */
import { appendFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { OwnedJournalObserver } from "../ui/codex-owned-journal.ts";

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

const run = "11111111-1111-4111-8111-111111111111";
const testRun = "33333333-3333-4333-8333-333333333333";
const line = (entry: object) => `${JSON.stringify(entry)}\n`;
const head =
  line({ n: 1, event: "construct", run, testRun }) +
  line({ n: 2, event: "spawn", run, seq: 1, launch: "server", pid: 9 });
const tail = line({ n: 3, event: "exit", run, seq: 1, code: 0, signal: null });

async function journal() {
  dir = await realpath(await mkdtemp(join(tmpdir(), "aw-observer-")));
  return join(dir, "codex-owned-children.jsonl");
}

it("accepts not-created only before the first sighting and when expected", async () => {
  const path = await journal();
  const observer = new OwnedJournalObserver(path, testRun);
  expect(await observer.read({ launchIds: [] })).toEqual({
    status: "missing",
  });
  expect((await observer.read({ launchIds: [run] })).status).toBe("invalid");
});

it("follows a growing history and summarizes it", async () => {
  const path = await journal();
  const observer = new OwnedJournalObserver(path, testRun);
  await writeFile(path, head);
  const first = await observer.read({ launchIds: [run] });
  expect(first).toMatchObject({ status: "ok", summary: { unexited: 1 } });
  await appendFile(path, tail);
  expect(await observer.read({ launchIds: [run] })).toMatchObject({
    status: "ok",
    summary: { unexited: 0, exited: 1 },
  });
});

it("refuses a seen journal that disappeared, emptied, shrank or was rewritten", async () => {
  for (const change of [
    async (path: string) => rm(path),
    async (path: string) => writeFile(path, ""),
    async (path: string) =>
      writeFile(path, line({ n: 1, event: "construct", run, testRun })),
    async (path: string) =>
      writeFile(path, head.replace('"pid":9', '"pid":8') + tail),
  ]) {
    const path = await journal();
    const observer = new OwnedJournalObserver(path, testRun);
    await writeFile(path, head);
    expect((await observer.read({ launchIds: [run] })).status).toBe("ok");
    await change(path);
    // A missing or rewritten file is invalid even after a valid sighting.
    expect((await observer.read({ launchIds: [run] })).status).toBe("invalid");
    // An invalid observer stays invalid.
    await writeFile(path, head + tail);
    expect((await observer.read({ launchIds: [run] })).status).toBe("invalid");
    await rm(dir!, { recursive: true, force: true });
    dir = undefined;
  }
});

const nextRun = "44444444-4444-4444-8444-444444444444";
const foreign = "55555555-5555-4555-8555-555555555555";
const second = line({ n: 1, event: "construct", run: nextRun, testRun });

it.each([
  ["another test run", head.replace(testRun, foreign), [run]],
  ["a different launch", head.replaceAll(run, foreign), [run]],
  ["a missing construct", head.split("\n").slice(1).join("\n"), [run]],
  ["an omitted second launch", head + tail, [run, nextRun]],
  ["out-of-order launches", second + head + tail, [run, nextRun]],
  ["an extra launch", head + tail + second, [run]],
  ["a log in a disabled area", head + tail, []],
])("rejects %s on first observation", async (_name, text, launchIds) => {
  const path = await journal();
  const observer = new OwnedJournalObserver(path, testRun);
  await writeFile(path, text);
  expect(await observer.read({ launchIds })).toEqual({ status: "invalid" });
});

it("rejects a foreign run appended after a previously valid launch", async () => {
  const path = await journal();
  const observer = new OwnedJournalObserver(path, testRun);
  await writeFile(path, head + tail);
  expect((await observer.read({ launchIds: [run] })).status).toBe("ok");
  await appendFile(path, second.replace(testRun, foreign));
  expect((await observer.read({ launchIds: [run, nextRun] })).status).toBe(
    "invalid",
  );
  await writeFile(path, head + tail + second);
  expect((await observer.read({ launchIds: [run, nextRun] })).status).toBe(
    "invalid",
  );
});

it("accepts the exact trusted launch order on append and final read", async () => {
  const path = await journal();
  const observer = new OwnedJournalObserver(path, testRun);
  await writeFile(path, head + tail);
  expect((await observer.read({ launchIds: [run] })).status).toBe("ok");
  await appendFile(path, second);
  for (let read = 0; read < 2; read++)
    expect(await observer.read({ launchIds: [run, nextRun] })).toMatchObject({
      status: "ok",
      summary: { runs: 2, unexited: 0 },
    });
});
