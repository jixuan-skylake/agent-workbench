/**
 * The G3 metadata baseline against a synthetic profile directory. File
 * bodies are sentinels that must never appear in a captured baseline.
 */
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  captureCodexProfileMetadata,
  compareCodexProfileMetadata,
} from "../ui/codex-g3-baseline.ts";

let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function profile() {
  root = await realpath(await mkdtemp(join(tmpdir(), "aw-g3-baseline-")));
  const home = join(root, ".codex");
  await mkdir(join(home, "skills", ".system", "skill-a"), { recursive: true });
  await mkdir(join(home, "sessions"));
  await writeFile(join(home, "state_5.sqlite"), "SENTINEL-DB");
  await writeFile(join(home, "state_5.sqlite-wal"), "SENTINEL-WAL");
  await writeFile(join(home, "config.toml"), "SENTINEL-CONFIG");
  await writeFile(join(home, "installation_id"), "SENTINEL-ID");
  await writeFile(join(home, "skills", ".system", ".marker"), "SENTINEL-M");
  await writeFile(join(home, "history.jsonl"), "SENTINEL-HISTORY");
  return home;
}

it("keeps only sqlite names and metadata, never bodies or other names", async () => {
  const home = await profile();
  const captured = await captureCodexProfileMetadata(home);
  const text = JSON.stringify(captured);
  expect(text).not.toMatch(/SENTINEL|history|sessions/);
  expect(captured.sqlite.map((entry) => entry.name)).toEqual([
    "state_5.sqlite",
    "state_5.sqlite-wal",
  ]);
  expect(captured.config?.kind).toBe("file");
  expect(captured.installationId?.kind).toBe("file");
  expect(captured.systemSkills?.kind).toBe("directory");
  expect(captured.systemSkillEntries.map((entry) => entry.name)).toEqual([
    ".marker",
    "skill-a",
  ]);
});

it("passes an unchanged profile and separates permitted updates", async () => {
  const home = await profile();
  const before = await captureCodexProfileMetadata(home);
  expect(compareCodexProfileMetadata(before, before)).toMatchObject({
    pass: true,
    newSqliteFiles: 0,
    stateIdentityChanged: false,
  });
  await utimes(join(home, "installation_id"), 1, 1);
  await mkdir(join(home, "skills", ".system", "skill-b"));
  await writeFile(join(home, "state_5.sqlite-shm"), "SENTINEL-SHM");
  const after = await captureCodexProfileMetadata(home);
  expect(compareCodexProfileMetadata(before, after)).toMatchObject({
    pass: true,
    newSqliteFiles: 0,
    installationIdChanged: true,
    configChanged: false,
    systemSkillEntriesAdded: 1,
  });
});

it("fails on a new sqlite file or a replaced state database", async () => {
  const home = await profile();
  const before = await captureCodexProfileMetadata(home);
  await writeFile(join(home, "other_1.sqlite"), "SENTINEL-NEW");
  expect(
    compareCodexProfileMetadata(
      before,
      await captureCodexProfileMetadata(home),
    ),
  ).toMatchObject({ pass: false, newSqliteFiles: 1 });

  await rm(join(home, "other_1.sqlite"));
  await writeFile(join(home, "replacement"), "SENTINEL-REPLACED");
  await rename(join(home, "replacement"), join(home, "state_5.sqlite"));
  expect(
    compareCodexProfileMetadata(
      before,
      await captureCodexProfileMetadata(home),
    ),
  ).toMatchObject({ pass: false, stateIdentityChanged: true });
});
