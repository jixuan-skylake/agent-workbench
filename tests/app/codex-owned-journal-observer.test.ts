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
  const observer = new OwnedJournalObserver(path);
  expect(await observer.read({ allowMissing: true })).toEqual({
    status: "missing",
  });
  expect((await observer.read({ allowMissing: false })).status).toBe("invalid");
});

it("follows a growing history and summarizes it", async () => {
  const path = await journal();
  const observer = new OwnedJournalObserver(path);
  await writeFile(path, head);
  const first = await observer.read({ allowMissing: false });
  expect(first).toMatchObject({ status: "ok", summary: { unexited: 1 } });
  await appendFile(path, tail);
  expect(await observer.read({ allowMissing: false })).toMatchObject({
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
    const observer = new OwnedJournalObserver(path);
    await writeFile(path, head);
    expect((await observer.read({ allowMissing: true })).status).toBe("ok");
    await change(path);
    // Even with allowMissing, a seen file can never become "missing".
    expect((await observer.read({ allowMissing: true })).status).toBe(
      "invalid",
    );
    // An invalid observer stays invalid.
    await writeFile(path, head + tail);
    expect((await observer.read({ allowMissing: true })).status).toBe(
      "invalid",
    );
    await rm(dir!, { recursive: true, force: true });
    dir = undefined;
  }
});
