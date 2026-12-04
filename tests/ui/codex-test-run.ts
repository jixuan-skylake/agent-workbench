/**
 * Runner side of the per-run test-instance binding (P3 R2, review I4).
 *
 * A trusted local runner that has just created a private test area writes
 * one owner-only record (exclusive create) naming a fresh random runId and
 * the device/inode of the area and of its userData. Every launch then passes
 * that runId and a fresh launchId on the command line; main checks the
 * record against the actual directories and claims the launch exactly once
 * (src/main/codex-catalog-mode.ts, verifyCodexTestRun).
 *
 * This only separates one test run (and each launch in it) from unrelated or
 * stale areas. It is not a read authorization, is never part of the G3
 * sample, and does not replace the native consent. It does not defend
 * against another process of the same local user forging a record; that is
 * outside the local trusted-test boundary.
 */
import { randomUUID } from "node:crypto";
import { lstat, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const CODEX_TEST_RUN_RECORD = "codex-test-run.json";

/** Write the run record for a freshly created area; returns the runId. */
export async function createCodexTestRun(
  area: string,
  userData: string,
): Promise<string> {
  const runId = randomUUID();
  const areaStat = await lstat(area, { bigint: true });
  const userDataStat = await lstat(userData, { bigint: true });
  await writeFile(
    join(area, CODEX_TEST_RUN_RECORD),
    JSON.stringify({
      format: "agent-workbench-codex-test-run",
      version: 1,
      runId,
      area: { dev: String(areaStat.dev), ino: String(areaStat.ino) },
      userData: {
        dev: String(userDataStat.dev),
        ino: String(userDataStat.ino),
      },
    }),
    { mode: 0o600, flag: "wx" },
  );
  return runId;
}

/** A fresh identifier for one launch inside the run. */
export function newLaunchId(): string {
  return randomUUID();
}
