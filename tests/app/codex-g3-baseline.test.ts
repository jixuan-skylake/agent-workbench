/**
 * The G3 metadata baseline against a synthetic profile directory (P3 R1,
 * review I3). File bodies are sentinels that must never appear in a captured
 * baseline. Optional entries may be absent; every other observation failure
 * makes the capture incomplete and the comparison UNKNOWN unless a
 * definitive failure was already observed.
 */
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  captureCodexProfileMetadata,
  compareCodexProfileMetadata,
  type BaselineFs,
} from "../ui/codex-g3-baseline.ts";

let root: string | undefined;
afterEach(async () => {
  if (root) {
    await chmod(join(root, ".codex", "skills"), 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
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
  expect(captured.complete).toBe(true);
  expect(captured.problems).toEqual([]);
  const text = JSON.stringify(captured);
  expect(text).not.toMatch(/SENTINEL|history|sessions/);
  expect(captured.metadata.sqlite.map((entry) => entry.name)).toEqual([
    "state_5.sqlite",
    "state_5.sqlite-wal",
  ]);
  expect(captured.metadata.config?.kind).toBe("file");
  expect(captured.metadata.installationId?.kind).toBe("file");
  expect(captured.metadata.systemSkills?.kind).toBe("directory");
  expect(
    captured.metadata.systemSkillEntries.map((entry) => entry.name),
  ).toEqual([".marker", "skill-a"]);
});

it("treats absent optional entries as absent, not as failures", async () => {
  const home = await profile();
  await rm(join(home, "skills"), { recursive: true });
  await rm(join(home, "config.toml"));
  await rm(join(home, "installation_id"));
  const captured = await captureCodexProfileMetadata(home);
  expect(captured).toMatchObject({ complete: true, problems: [] });
  expect(captured.metadata.config).toBeNull();
  expect(captured.metadata.systemSkills).toBeNull();
});

it("never follows a linked profile, skills or .system directory", async () => {
  const home = await profile();
  const elsewhere = join(root!, "elsewhere");
  await mkdir(elsewhere);
  await writeFile(join(elsewhere, "SENTINEL-OUTSIDE"), "x");

  await rename(join(home, "skills", ".system"), join(root!, "moved-system"));
  await symlink(elsewhere, join(home, "skills", ".system"));
  const linkedSystem = await captureCodexProfileMetadata(home);
  expect(linkedSystem.complete).toBe(false);
  expect(linkedSystem.problems).toContain("system-not-directory");
  expect(JSON.stringify(linkedSystem)).not.toMatch(/SENTINEL-OUTSIDE/);

  const linkedHome = join(root!, "linked-home");
  await symlink(home, linkedHome);
  const viaLink = await captureCodexProfileMetadata(linkedHome);
  expect(viaLink.complete).toBe(false);
  expect(viaLink.problems).toContain("root-not-directory");
  expect(viaLink.metadata.sqlite).toEqual([]);
});

it("reports an unreadable directory as incomplete, not empty", async () => {
  const home = await profile();
  await chmod(join(home, "skills"), 0o000);
  const captured = await captureCodexProfileMetadata(home);
  expect(captured.complete).toBe(false);
  expect(captured.problems).toContain("skills-unreadable");
});

it("keeps a listed sqlite entry whose metadata vanished as an anomaly", async () => {
  const home = await profile();
  const before = await captureCodexProfileMetadata(home);
  await writeFile(join(home, "other.sqlite"), "SENTINEL-NEW");
  // The entry is listed, then disappears before its lstat.
  const racing: BaselineFs = {
    lstat: async (path) => {
      if (path.endsWith("other.sqlite")) {
        const error = new Error("gone") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return lstat(path, { bigint: true });
    },
    readdir: (path) => readdir(path),
    realpath: (path) => realpath(path),
  };
  const after = await captureCodexProfileMetadata(home, racing);
  expect(after.complete).toBe(false);
  expect(after.problems).toContain("sqlite-entry-unavailable");
  expect(after.metadata.sqlite.map((entry) => entry.name)).toContain(
    "other.sqlite",
  );
  // The new name is still a definitive failure, never "0 new files".
  expect(compareCodexProfileMetadata(before, after)).toMatchObject({
    verdict: "FAIL",
    newSqliteFiles: 1,
  });
});

it("reports a directory that changed during enumeration", async () => {
  const home = await profile();
  let calls = 0;
  const changing: BaselineFs = {
    lstat: async (path) => {
      const stat = await lstat(path, { bigint: true });
      // Keep the Stats prototype (isDirectory etc.) and change only ino.
      if (path === home && ++calls === 2)
        return Object.assign(
          Object.create(Object.getPrototypeOf(stat) as object) as typeof stat,
          stat,
          { ino: stat.ino + 1n },
        );
      return stat;
    },
    readdir: (path) => readdir(path),
    realpath: (path) => realpath(path),
  };
  const captured = await captureCodexProfileMetadata(home, changing);
  expect(captured.complete).toBe(false);
  expect(captured.problems).toContain("root-changed");
});

it("passes an unchanged profile and separates permitted updates", async () => {
  const home = await profile();
  const before = await captureCodexProfileMetadata(home);
  expect(compareCodexProfileMetadata(before, before)).toMatchObject({
    verdict: "PASS",
    newSqliteFiles: 0,
    stateIdentityChanged: false,
  });
  await utimes(join(home, "installation_id"), 1, 1);
  await mkdir(join(home, "skills", ".system", "skill-b"));
  await writeFile(join(home, "state_5.sqlite-shm"), "SENTINEL-SHM");
  const after = await captureCodexProfileMetadata(home);
  expect(compareCodexProfileMetadata(before, after)).toMatchObject({
    verdict: "PASS",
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
  ).toMatchObject({ verdict: "FAIL", newSqliteFiles: 1 });

  await rm(join(home, "other_1.sqlite"));
  await writeFile(join(home, "replacement"), "SENTINEL-REPLACED");
  await rename(join(home, "replacement"), join(home, "state_5.sqlite"));
  expect(
    compareCodexProfileMetadata(
      before,
      await captureCodexProfileMetadata(home),
    ),
  ).toMatchObject({ verdict: "FAIL", stateIdentityChanged: true });
});

it("is UNKNOWN when either side is incomplete without a definitive failure", async () => {
  const home = await profile();
  const before = await captureCodexProfileMetadata(home);
  await chmod(join(home, "skills"), 0o000);
  const after = await captureCodexProfileMetadata(home);
  expect(compareCodexProfileMetadata(before, after).verdict).toBe("UNKNOWN");
  expect(compareCodexProfileMetadata(after, before).verdict).toBe("UNKNOWN");
});
