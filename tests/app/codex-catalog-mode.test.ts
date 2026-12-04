/**
 * P3 main-process Codex wiring helpers: the strict test gate, the per-run
 * test-instance binding shared by the synthetic and G3 constructs, construct
 * planning, the frozen fake helper and its owned spawn/exit journal, the
 * native consent wording, project restriction, the combined Quit barrier,
 * the "default off" publication and the renderer's per-source locate hint.
 *
 * Everything runs against temporary synthetic directories. The synthetic
 * client runs only the frozen tests/fixtures/fake-codex-catalog-helper.mjs
 * bytes (process.execPath -e), never the official component, and never reads
 * a real profile. Exit evidence comes from the parent's own ChildProcess
 * events recorded in the journal; no process table is scanned. A temporary
 * area is removed only after every client close confirmed its exit.
 */
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexBoundScope } from "../../src/catalog/catalog.js";
import { CODEX_COMPONENT } from "../../src/catalog/codex-binary.js";
import { WorkbenchBridge } from "../../src/main/bridge.js";
import {
  CODEX_G3_SHA256_FLAG,
  CODEX_G3_SPEC_FLAG,
  CODEX_SYNTHETIC_FLAG,
  CODEX_TEST_LAUNCH_FLAG,
  CODEX_TEST_RUN_FLAG,
  CODEX_TEST_RUN_RECORD as MAIN_RUN_RECORD,
  SYNTHETIC_HELPER_SHA256,
  TEST_USER_DATA_FLAG,
  closeOwnedCatalogProcesses,
  codexConsentOptions,
  createSyntheticCodexConstruct,
  loadFrozenSyntheticHelper,
  planCodexConstruct,
  restrictCodexAdapterToProject,
  selectCodexCatalogMode,
  verifyCodexTestRun,
} from "../../src/main/codex-catalog-mode.js";
import { createCodexSourceAdapter } from "../../src/main/catalog-ports.js";
import { CodexCatalogClient } from "../../src/main/codex-catalog-client.js";
import { DirectoryLeases } from "../../src/main/directories.js";
import {
  catalogFailureReason,
  validateCatalogInvalidation,
  type OpenCatalogOutcome,
} from "../../src/shared/catalog.js";
import type { Result } from "../../src/shared/contracts.js";
import {
  emptyObservation,
  reduceObservation,
} from "../../src/renderer/components/SessionCatalog.js";
import { OwnedJournalObserver } from "../ui/codex-owned-journal.ts";
import {
  CODEX_TEST_RUN_RECORD,
  createCodexTestRun,
  newLaunchId,
} from "../ui/codex-test-run.ts";

const helper = fileURLToPath(
  new URL("../fixtures/fake-codex-catalog-helper.mjs", import.meta.url),
);
const cleanups: Array<() => Promise<void>> = [];
/** Areas that must be kept because an owned exit was not confirmed. */
const keep = new Set<string>();
async function runCleanups() {
  const errors: unknown[] = [];
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}
afterEach(runCleanups);

async function area(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "aw-codex-mode-")));
  cleanups.push(async () => {
    if (!keep.has(dir)) await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** Register close ahead of the same area's removal callback. */
function closeBeforeRemoval(
  dir: string,
  close: () => Promise<{ exitObserved: boolean }>,
) {
  cleanups.push(async () => {
    // Keep the area even if close rejects. Only this client's confirmed exit
    // can release the area for the later removal callback.
    keep.add(dir);
    const closed = await close();
    if (!closed.exitObserved) {
      throw new Error(`owned exit unconfirmed; kept ${dir}`);
    }
    keep.delete(dir);
  });
}

describe("synthetic client teardown", () => {
  it.each(["rejected", "unconfirmed", "confirmed"] as const)(
    "preserves the actual cleanup result and area for %s exit",
    async (outcome) => {
      const dir = await area();
      const failure = new Error("close rejected");
      closeBeforeRemoval(dir, async () => {
        if (outcome === "rejected") throw failure;
        return { exitObserved: outcome === "confirmed" };
      });
      try {
        const cleanup = runCleanups();
        if (outcome === "confirmed") {
          await cleanup;
          await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          if (outcome === "rejected")
            await expect(cleanup).rejects.toBe(failure);
          else await expect(cleanup).rejects.toThrow("owned exit unconfirmed");
          expect((await lstat(dir)).isDirectory()).toBe(true);
        }
      } finally {
        // This case never launches any client, so its own fixture is safe to remove.
        keep.delete(dir);
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

async function writePrivate(path: string, data: unknown, mode = 0o600) {
  await writeFile(path, JSON.stringify(data), { mode });
  await chmod(path, mode);
}

describe("selectCodexCatalogMode", () => {
  const userData = "/private/var/aw-test/workbench";
  const userDataArg = `${TEST_USER_DATA_FLAG}${userData}`;
  const runId = "aaaaaaaa-1111-4111-8111-11111111111b";
  const launchId = "22222222-2222-4222-8222-222222222222";
  const runArgs = [
    `${CODEX_TEST_RUN_FLAG}${runId}`,
    `${CODEX_TEST_LAUNCH_FLAG}${launchId}`,
  ];
  const base = {
    isPackaged: false,
    nodeEnv: "test",
    testUserData: userData,
    argv: [userDataArg] as string[],
  };
  const fixtureArg = `${CODEX_SYNTHETIC_FLAG}/private/var/aw-test/codex-fixture.json`;
  const sha = "a".repeat(64);
  const specArgs = [
    `${CODEX_G3_SPEC_FLAG}/Users/someone/private/g3.json`,
    `${CODEX_G3_SHA256_FLAG}${sha}`,
  ];

  it("is off without an explicit test flag, even inside the test gate", () => {
    expect(selectCodexCatalogMode(base)).toEqual({ kind: "off" });
    expect(
      selectCodexCatalogMode({ ...base, argv: [userDataArg, ...runArgs] }),
    ).toEqual({ kind: "off" });
  });

  it("never leaves off for a packaged app, a non-test env or an unsafe userData", () => {
    for (const input of [
      {
        ...base,
        argv: [userDataArg, fixtureArg, ...runArgs],
        isPackaged: true,
      },
      {
        ...base,
        argv: [userDataArg, ...specArgs, ...runArgs],
        isPackaged: true,
      },
      {
        ...base,
        argv: [userDataArg, fixtureArg, ...runArgs],
        nodeEnv: "production",
      },
      {
        ...base,
        argv: [userDataArg, ...specArgs, ...runArgs],
        nodeEnv: undefined,
      },
      { ...base, argv: [fixtureArg, ...runArgs], testUserData: undefined },
      {
        ...base,
        argv: [
          `${TEST_USER_DATA_FLAG}relative/workbench`,
          fixtureArg,
          ...runArgs,
        ],
        testUserData: "relative/workbench",
      },
    ])
      expect(selectCodexCatalogMode(input)).toEqual({ kind: "off" });
  });

  it("requires exactly one userData argument naming the same directory", () => {
    for (const argv of [
      [fixtureArg, ...runArgs],
      [userDataArg, userDataArg, fixtureArg, ...runArgs],
      [
        userDataArg,
        `${TEST_USER_DATA_FLAG}/other/workbench`,
        fixtureArg,
        ...runArgs,
      ],
      [`${TEST_USER_DATA_FLAG}/other/workbench`, fixtureArg, ...runArgs],
    ])
      expect(selectCodexCatalogMode({ ...base, argv })).toEqual({
        kind: "off",
      });
  });

  it("requires exactly one run and one launch identifier for both constructs", () => {
    for (const construct of [[fixtureArg], specArgs]) {
      for (const ids of [
        [],
        [runArgs[0]!],
        [runArgs[1]!],
        [...runArgs, runArgs[1]!],
        [...runArgs, runArgs[0]!],
        [`${CODEX_TEST_RUN_FLAG}not-a-uuid`, runArgs[1]!],
        [runArgs[0]!, `${CODEX_TEST_LAUNCH_FLAG}${runId}`],
        [`${CODEX_TEST_RUN_FLAG}${runId.toUpperCase()}`, runArgs[1]!],
      ])
        expect(
          selectCodexCatalogMode({
            ...base,
            argv: [userDataArg, ...construct, ...ids],
          }),
          `${construct[0]} ${ids.join(" ")}`,
        ).toEqual({ kind: "off" });
    }
  });

  it("rejects ambiguous, repeated, relative or out-of-area flags", () => {
    for (const extra of [
      [fixtureArg, ...specArgs],
      [fixtureArg, fixtureArg],
      [...specArgs, specArgs[0]!],
      [specArgs[0]!],
      [`${CODEX_G3_SHA256_FLAG}${sha}`],
      [specArgs[0]!, `${CODEX_G3_SHA256_FLAG}${"A".repeat(64)}`],
      [specArgs[0]!, `${CODEX_G3_SHA256_FLAG}abc`],
      [`${CODEX_SYNTHETIC_FLAG}fixture.json`],
      [`${CODEX_G3_SPEC_FLAG}g3.json`, `${CODEX_G3_SHA256_FLAG}${sha}`],
      [`${CODEX_SYNTHETIC_FLAG}/elsewhere/codex-fixture.json`],
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test/sub/codex-fixture.json`],
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test`],
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test/../x/codex-fixture.json`],
    ])
      expect(
        selectCodexCatalogMode({
          ...base,
          argv: [userDataArg, ...extra, ...runArgs],
        }),
      ).toEqual({ kind: "off" });
  });

  it("rejects a duplicate absolute userData argument for both constructs", () => {
    for (const construct of [[fixtureArg], specArgs]) {
      expect(
        selectCodexCatalogMode({
          ...base,
          argv: [userDataArg, userDataArg, ...construct, ...runArgs],
        }),
        construct[0],
      ).toEqual({ kind: "off" });
    }
  });

  it("selects exactly one gated construct bound to this run and launch", () => {
    expect(
      selectCodexCatalogMode({
        ...base,
        argv: [userDataArg, fixtureArg, ...runArgs],
      }),
    ).toEqual({
      kind: "synthetic",
      fixturePath: "/private/var/aw-test/codex-fixture.json",
      area: "/private/var/aw-test",
      userData,
      runId,
      launchId,
    });
    expect(
      selectCodexCatalogMode({
        ...base,
        argv: [userDataArg, ...specArgs, ...runArgs],
      }),
    ).toEqual({
      kind: "g3-candidate",
      specPath: "/Users/someone/private/g3.json",
      specSha256: sha,
      area: "/private/var/aw-test",
      userData,
      runId,
      launchId,
    });
  });
});

/** A synthetic area laid out like the Electron runner prepares it. */
async function syntheticArea(options: Record<string, unknown> = {}) {
  const dir = await area();
  await chmod(dir, 0o700);
  const userData = join(dir, "workbench");
  const home = join(dir, "home");
  const codexHome = join(home, ".codex");
  const appRoot = join(dir, "Fake.app");
  const executable = join(appRoot, "Contents", "MacOS", "codex");
  const work = join(userData, "codex-catalog");
  const project = join(dir, "project");
  await mkdir(userData, { mode: 0o700 });
  await mkdir(codexHome, { recursive: true });
  await mkdir(join(appRoot, "Contents", "MacOS"), { recursive: true });
  await mkdir(work, { mode: 0o700 });
  await mkdir(project);
  await writeFile(executable, "synthetic");
  await writeFile(join(codexHome, "state_5.sqlite"), "");
  await writeFile(
    join(codexHome, "fake-scenario.json"),
    JSON.stringify(options),
  );
  const fixtureFile = join(dir, "codex-fixture.json");
  await writePrivate(fixtureFile, { home, appRoot, executable });
  const runId = await createCodexTestRun(dir, userData);
  const mode = (launchId = newLaunchId()) => ({
    kind: "synthetic" as const,
    fixturePath: fixtureFile,
    area: dir,
    userData,
    runId,
    launchId,
  });
  return {
    dir,
    userData,
    home,
    codexHome,
    appRoot,
    executable,
    work,
    project,
    fixtureFile,
    runId,
    mode,
  };
}

/** The G3 mode for an area (the sample itself is tested separately). */
const g3Mode = (
  s: Awaited<ReturnType<typeof syntheticArea>>,
  launchId = newLaunchId(),
) => ({
  kind: "g3-candidate" as const,
  specPath: join(s.dir, "g3.json"),
  specSha256: "b".repeat(64),
  area: s.dir,
  userData: s.userData,
  runId: s.runId,
  launchId,
});

describe("per-run test instance binding (both constructs)", () => {
  it("accepts this run's private area and claims each launch once", async () => {
    const s = await syntheticArea();
    const first = s.mode();
    expect(await verifyCodexTestRun(first)).toBe(true);
    expect(
      (
        await lstat(join(s.dir, `codex-test-launch-${first.launchId}.json`))
      ).isFile(),
    ).toBe(true);
    // Replaying the same launch is refused; ordered later launches are not.
    expect(await verifyCodexTestRun(first)).toBe(false);
    expect(await verifyCodexTestRun(s.mode())).toBe(true);
    expect(await verifyCodexTestRun(g3Mode(s))).toBe(true);
  });

  it("refuses a missing, foreign or mismatched run record", async () => {
    for (const kind of ["synthetic", "g3"] as const) {
      const build = (
        s: Awaited<ReturnType<typeof syntheticArea>>,
        launch = newLaunchId(),
      ) => (kind === "synthetic" ? s.mode(launch) : g3Mode(s, launch));
      // CLI names another run than the record.
      const s = await syntheticArea();
      expect(
        await verifyCodexTestRun({ ...build(s), runId: randomUUID() }),
        `${kind} cli mismatch`,
      ).toBe(false);
      // A legitimate private but stale area: its record is from another run.
      const stale = await syntheticArea();
      await rm(join(stale.dir, CODEX_TEST_RUN_RECORD));
      await createCodexTestRun(stale.dir, stale.userData);
      expect(await verifyCodexTestRun(build(stale)), `${kind} stale`).toBe(
        false,
      );
      // No record at all.
      const missing = await syntheticArea();
      await rm(join(missing.dir, CODEX_TEST_RUN_RECORD));
      expect(await verifyCodexTestRun(build(missing)), `${kind} missing`).toBe(
        false,
      );
      // A record copied from another area names other directory identities.
      const source = await syntheticArea();
      const target = await syntheticArea();
      await rm(join(target.dir, CODEX_TEST_RUN_RECORD));
      await copyFile(
        join(source.dir, CODEX_TEST_RUN_RECORD),
        join(target.dir, CODEX_TEST_RUN_RECORD),
      );
      expect(
        await verifyCodexTestRun({ ...build(target), runId: source.runId }),
        `${kind} copied`,
      ).toBe(false);
      // A replaced userData directory no longer matches the record.
      const replaced = await syntheticArea();
      await rename(replaced.userData, join(replaced.dir, "old-workbench"));
      await mkdir(replaced.userData, { mode: 0o700 });
      expect(
        await verifyCodexTestRun(build(replaced)),
        `${kind} replaced`,
      ).toBe(false);
      // A loosely permitted record.
      const loose = await syntheticArea();
      await chmod(join(loose.dir, CODEX_TEST_RUN_RECORD), 0o644);
      expect(await verifyCodexTestRun(build(loose)), `${kind} 0644`).toBe(
        false,
      );
    }
  });

  it("refuses shared, linked or loosely permitted directories", async () => {
    const s = await syntheticArea();
    await chmod(s.dir, 0o755);
    expect(await verifyCodexTestRun(s.mode())).toBe(false);
    await chmod(s.dir, 0o700);
    await chmod(s.userData, 0o755);
    expect(await verifyCodexTestRun(g3Mode(s))).toBe(false);
    await chmod(s.userData, 0o700);
    const linked = join(await area(), "link-area");
    await symlink(s.dir, linked);
    for (const mode of [s.mode(), g3Mode(s)]) {
      for (const outside of [linked, "/", homedir()]) {
        expect(
          await verifyCodexTestRun({
            ...mode,
            area: outside,
            userData: join(outside, "workbench"),
          }),
          `${mode.kind} ${outside}`,
        ).toBe(false);
      }
    }
  });
});

describe("planCodexConstruct", () => {
  const helperPath = helper;

  it("plans the synthetic construct only for a bound run and valid fixture", async () => {
    const s = await syntheticArea();
    const plan = await planCodexConstruct(s.mode(), { helperPath });
    expect(plan).toMatchObject({
      kind: "synthetic",
      fixture: { home: s.home, appRoot: s.appRoot, executable: s.executable },
      runId: s.runId,
    });
    expect(await planCodexConstruct({ kind: "off" }, { helperPath })).toEqual({
      kind: "off",
    });
    // A changed helper or a fixture naming a script is refused.
    const dir = await area();
    const copy = join(dir, "helper.mjs");
    await writeFile(copy, `${await readFile(helper, "utf8")}\n//x`);
    expect(await planCodexConstruct(s.mode(), { helperPath: copy })).toEqual({
      kind: "off",
    });
    await writePrivate(s.fixtureFile, {
      home: s.home,
      appRoot: s.appRoot,
      executable: s.executable,
      helperScript: join(s.dir, "x.mjs"),
    });
    expect(await planCodexConstruct(s.mode(), { helperPath })).toEqual({
      kind: "off",
    });
  });

  it.each([0o400, 0o640, 0o644])(
    "refuses a fixture with mode %i after the area was claimed",
    async (mode) => {
      const s = await syntheticArea();
      await chmod(s.fixtureFile, mode);
      expect(await planCodexConstruct(s.mode(), { helperPath })).toEqual({
        kind: "off",
      });
    },
  );

  it("rejects fixture paths outside the area or a home inside userData", async () => {
    const s = await syntheticArea();
    const outside = await syntheticArea();
    const fixture = {
      home: s.home,
      appRoot: s.appRoot,
      executable: s.executable,
    };
    const nestedHome = join(s.userData, "home");
    await mkdir(nestedHome);
    for (const invalid of [
      { home: outside.home },
      { home: s.userData },
      { home: nestedHome },
      { appRoot: outside.appRoot },
      { executable: outside.executable },
    ]) {
      await writePrivate(s.fixtureFile, { ...fixture, ...invalid });
      expect(
        await planCodexConstruct(s.mode(), { helperPath }),
        JSON.stringify(invalid),
      ).toEqual({ kind: "off" });
    }
  });

  it("refuses when Electron's actual userData is not the gated one", async () => {
    const s = await syntheticArea();
    expect(
      await planCodexConstruct(s.mode(), {
        helperPath,
        actualUserData: join(s.dir, "other"),
      }),
    ).toEqual({ kind: "off" });
    expect(
      await planCodexConstruct(s.mode(), {
        helperPath,
        actualUserData: s.userData,
      }),
    ).toMatchObject({ kind: "synthetic" });
    // Runner and main name the same record file.
    expect(MAIN_RUN_RECORD).toBe(CODEX_TEST_RUN_RECORD);
  });

  it("checks the G3 run binding before the sample is even read", async () => {
    const s = await syntheticArea();
    const readSpec = vi.fn(async () => ({
      sha256: "b".repeat(64),
      spec: { projectPath: s.project, samples: [] },
    }));
    expect(
      await planCodexConstruct(
        { ...g3Mode(s), runId: randomUUID() },
        { helperPath, readSpec },
      ),
    ).toEqual({ kind: "off" });
    await chmod(s.dir, 0o755);
    expect(
      await planCodexConstruct(g3Mode(s), { helperPath, readSpec }),
    ).toEqual({ kind: "off" });
    await chmod(s.dir, 0o700);
    expect(
      await planCodexConstruct(g3Mode(s), {
        helperPath,
        readSpec,
        actualUserData: join(s.dir, "other"),
      }),
    ).toEqual({ kind: "off" });
    const linked = join(await area(), "linked");
    await symlink(s.dir, linked);
    for (const outside of [linked, "/", homedir()]) {
      expect(
        await planCodexConstruct(
          { ...g3Mode(s), area: outside, userData: join(outside, "workbench") },
          { helperPath, readSpec },
        ),
        outside,
      ).toEqual({ kind: "off" });
    }
    const linkedUserData = join(s.dir, "linked-workbench");
    await symlink(s.userData, linkedUserData);
    expect(
      await planCodexConstruct(
        { ...g3Mode(s), userData: linkedUserData },
        { helperPath, readSpec },
      ),
    ).toEqual({ kind: "off" });
    expect(readSpec).not.toHaveBeenCalled();
    const mode = g3Mode(s);
    expect(
      await planCodexConstruct(mode, { helperPath, readSpec }),
    ).toMatchObject({
      kind: "g3-candidate",
      bound: { sha256: "b".repeat(64) },
    });
    expect(readSpec).toHaveBeenCalledWith(mode.specPath, mode.specSha256);
    // A sample the runner did not bind is refused by the shared reader.
    expect(
      await planCodexConstruct(g3Mode(s), {
        helperPath,
        readSpec: async () => undefined,
      }),
    ).toEqual({ kind: "off" });
  });
});

describe("frozen synthetic helper", () => {
  it("pins the exact bytes of the P3 fixture", async () => {
    const bytes = await readFile(helper);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      SYNTHETIC_HELPER_SHA256,
    );
    expect(await loadFrozenSyntheticHelper(helper)).toBe(
      bytes.toString("utf8"),
    );
  });

  it("refuses a changed copy, another script or a link", async () => {
    const dir = await area();
    const copy = join(dir, "helper.mjs");
    await copyFile(helper, copy);
    expect(await loadFrozenSyntheticHelper(copy)).toBeDefined();
    await writeFile(copy, `${await readFile(copy, "utf8")}\n// changed`);
    expect(await loadFrozenSyntheticHelper(copy)).toBeUndefined();
    const other = join(dir, "other.mjs");
    await writeFile(other, "process.exit(0)");
    expect(await loadFrozenSyntheticHelper(other)).toBeUndefined();
    const link = join(dir, "link.mjs");
    await symlink(helper, link);
    expect(await loadFrozenSyntheticHelper(link)).toBeUndefined();
  });
});

describe("synthetic construct with the owned journal", () => {
  async function client(
    options: Record<string, unknown> = {},
    append?: (path: string, text: string) => void,
  ) {
    const s = await syntheticArea(options);
    const plan = await planCodexConstruct(s.mode(), { helperPath: helper });
    if (plan.kind !== "synthetic") throw new Error("expected synthetic plan");
    const construct = createSyntheticCodexConstruct(plan, {
      clientVersion: "0.1.0",
      workRoot: s.work,
      ...(append ? { append } : {}),
    });
    const c = new CodexCatalogClient({
      ...construct.options,
      environment: {},
      timeouts: {
        page: 3_000,
        initialize: 3_000,
        preflight: 3_000,
        eof: 300,
        term: 300,
        kill: 1_000,
      },
    });
    // Close before the area cleanup runs; keep the area if exit is unproven.
    closeBeforeRemoval(s.dir, () => c.close());
    const adapter = createCodexSourceAdapter(c);
    const directoryIdentity = {
      selectedPath: s.project,
      canonicalPath: s.project,
      device: "1",
      inode: "2",
    };
    const project = { projectId: randomUUID(), directoryIdentity };
    const prepared = value(
      await adapter.prepareSource(project, new AbortController().signal),
    );
    if (!prepared.available) throw new Error(JSON.stringify(prepared));
    const scope: CodexBoundScope = Object.freeze({
      ...project,
      source: "codex",
      sourceInstance: prepared.sourceInstance,
      codexReader: prepared.codexReader!,
      allowedRead: "codex-bundled-helper-indexed-thread-list",
    });
    return {
      s,
      c,
      adapter,
      scope,
      construct,
      plan,
      observer: new OwnedJournalObserver(plan.journalPath, s.runId),
    };
  }

  async function firstPage(w: Awaited<ReturnType<typeof client>>) {
    return value(
      await w.adapter.listCursorPage(
        w.scope,
        { lane: "active", cursor: null },
        25,
        new AbortController().signal,
      ),
    );
  }

  it("refuses to start any file other than the synthetic fixture", async () => {
    const { construct, s } = await client();
    expect(() =>
      construct.options.spawn!(CODEX_COMPONENT.executable, [], {
        cwd: s.dir,
        env: {},
      }),
    ).toThrow();
  });

  it("reads frozen pages and journals this launch's real exit events", async () => {
    const w = await client();
    const page = await firstPage(w);
    expect(page.rows).toHaveLength(1);
    expect(page.nextCursor).toBe("a1");
    expect(JSON.stringify(page)).not.toMatch(/SENTINEL/);
    const during = await w.observer.read({ launchIds: [w.plan.launchId] });
    if (during.status !== "ok") throw new Error(during.status);
    expect(during.summary.perRun[w.plan.launchId]).toMatchObject({
      spawned: 2,
      exited: 1,
      unexited: 1,
    });
    expect(await w.c.close()).toEqual({ exitObserved: true });
    const after = await w.observer.read({ launchIds: [w.plan.launchId] });
    if (after.status !== "ok") throw new Error(after.status);
    expect(after.summary.perRun[w.plan.launchId]).toMatchObject({
      spawned: 2,
      exited: 2,
      unexited: 0,
    });
    expect(w.construct.journal()).toEqual({ written: 5, failed: 0 });
  });

  it("records SIGKILL when the helper ignores EOF and TERM", async () => {
    const w = await client({ onEof: "ignore", onTerm: "ignore" });
    await firstPage(w);
    expect(await w.c.close()).toEqual({ exitObserved: true });
    const after = await w.observer.read({ launchIds: [w.plan.launchId] });
    if (after.status !== "ok") throw new Error(after.status);
    expect(after.summary.unexited).toBe(0);
    expect(after.summary.signals).toContain("SIGKILL");
  });

  it("makes a failed journal write visible and the journal unprovable", async () => {
    let calls = 0;
    const w = await client({}, (path, text) => {
      // Drop the third line (the preflight's exit) as a failed write.
      if (++calls === 3) throw new Error("disk full");
      writeFileSyncAppend(path, text);
    });
    await firstPage(w);
    expect(await w.c.close()).toEqual({ exitObserved: true });
    expect(w.construct.journal().failed).toBe(1);
    expect((await lstat(`${w.plan.journalPath}.failed`)).isFile()).toBe(true);
    expect(
      (await w.observer.read({ launchIds: [w.plan.launchId] })).status,
    ).toBe("invalid");
  });
});

function writeFileSyncAppend(path: string, text: string) {
  appendFileSync(path, text, { mode: 0o600 });
}

describe("restrictCodexAdapterToProject", () => {
  it("refuses every other project before reaching the reader", async () => {
    const inner = {
      prepareSource: vi.fn(async () => ({
        ok: true as const,
        value: { available: false as const, reason: "not-integrated" as const },
      })),
      verifyScope: vi.fn(async () => null),
      listCursorPage: vi.fn(async () => ({
        ok: true as const,
        value: { rawCount: 0, rows: [], excluded: 0, nextCursor: null },
      })),
    };
    const restricted = restrictCodexAdapterToProject(
      inner,
      "/approved/project",
    );
    const project = (canonicalPath: string) => ({
      projectId: randomUUID(),
      directoryIdentity: {
        selectedPath: canonicalPath,
        canonicalPath,
        device: "1",
        inode: "2",
      },
    });
    expect(
      await restricted.prepareSource(
        project("/approved/other"),
        new AbortController().signal,
      ),
    ).toEqual({
      ok: true,
      value: { available: false, reason: "scope-unverified" },
    });
    const otherScope = {
      ...project("/approved/project-2"),
      source: "codex",
    } as unknown as CodexBoundScope;
    expect(await restricted.verifyScope(otherScope)).toBe("scope-unverified");
    expect(
      (
        await restricted.listCursorPage(
          otherScope,
          { lane: "active", cursor: null },
          25,
          new AbortController().signal,
        )
      ).ok,
    ).toBe(false);
    expect(inner.prepareSource).not.toHaveBeenCalled();
    expect(inner.verifyScope).not.toHaveBeenCalled();
    expect(inner.listCursorPage).not.toHaveBeenCalled();

    await restricted.prepareSource(
      project("/approved/project"),
      new AbortController().signal,
    );
    expect(inner.prepareSource).toHaveBeenCalledTimes(1);
  });
});

describe("codexConsentOptions", () => {
  const scope = {
    projectId: randomUUID(),
    directoryIdentity: {
      selectedPath: "/Users/x/项目",
      canonicalPath: "/Users/x/项目",
      device: "1",
      inode: "2",
    },
    source: "codex",
    sourceInstance: { configRoot: "/Users/x/.codex", device: "3", inode: "4" },
    codexReader: { kind: "bundled-cli", version: "0.171.0-alpha.13" },
    allowedRead: "codex-bundled-helper-indexed-thread-list",
  } as const satisfies CodexBoundScope;

  it("defaults to cancel and names the exact directory, profile and component", () => {
    const options = codexConsentOptions(scope);
    expect(options.buttons).toEqual(["取消", "允许读取 Codex 会话"]);
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(0);
    expect(options.detail).toContain("项目目录：/Users/x/项目\n");
    expect(options.detail).toContain("默认 Codex 资料目录：/Users/x/.codex\n");
    expect(options.detail).toContain("0.171.0-alpha.13");
    expect(options.title).not.toMatch(/Claude/);
    expect(options.detail).not.toMatch(/Claude/);
  });

  it("states the approved side effects without claiming isolation", () => {
    const { detail } = codexConsentOptions(scope);
    for (const required of [
      "工作目录与上述项目目录完全相同",
      "活跃与归档",
      "子 Agent",
      "分叉",
      "工作台不调用会话正文读取接口",
      "探测会话路径",
      "会话文件的元数据头",
      "历史标题索引",
      "工作台不直接打开这些文件",
      "只通过官方接口接收列表",
      "名称、预览、会话文件路径等额外字段",
      "丢弃这些额外字段",
      "短暂进入本机内存",
      "当前账号可见",
      "组件载入的登录身份",
      "旧版无账号标记的记录可能跨账号可见",
      "API Key 模式不按账号筛选",
      "仍受本次目录等查询条件限制",
      "不保证账号隔离",
      "载入登录和配置",
      "可能联网",
      "诊断日志",
      "系统技能",
      "installation_id",
      "组织强制功能",
      "遥测",
      "不直接读取配置、环境变量值、凭据或私有数据库内容",
      "迁移或回填本地索引",
      "损坏时可能先备份再重建",
      "共享资料目录",
      "不提供跨版本互斥",
      "不保证不同版本并发兼容",
      "分页结果可能变化",
      "建议首次读取前先手动重启",
      "无法隔离这些写入",
      "不展示、不保存、不转发",
      "固定使用上述默认资料目录的索引",
      "不追随其它索引位置",
      "不接受上述范围或副作用时，请取消",
      "撤回读取权限",
    ])
      expect(detail).toContain(required);
    expect(detail).not.toMatch(
      /从未进入内存|零读取|零留存|账号专属|只读取上述默认资料目录中已有的索引/,
    );
  });
});

describe("closeOwnedCatalogProcesses", () => {
  const closer = (exitObserved: boolean) => ({
    close: vi.fn(async () => ({ exitObserved })),
  });

  it("confirms Quit only when every owned process confirmed exit", async () => {
    expect(
      await closeOwnedCatalogProcesses(
        closer(true),
        closer(true),
        closer(true),
      ),
    ).toEqual({ exitObserved: true });
    // One source exiting never offsets another source's unknown.
    expect(
      await closeOwnedCatalogProcesses(
        closer(true),
        closer(true),
        closer(false),
      ),
    ).toEqual({ exitObserved: false });
    expect(
      await closeOwnedCatalogProcesses(
        closer(true),
        closer(false),
        closer(true),
      ),
    ).toEqual({ exitObserved: false });
    const failing = {
      close: vi.fn(async (): Promise<{ exitObserved: boolean }> => {
        throw new Error("x");
      }),
    };
    expect(
      await closeOwnedCatalogProcesses(closer(true), closer(true), failing),
    ).toEqual({ exitObserved: false });
  });

  it("asks every process to close in the same call, also on retry", async () => {
    const db = closer(true);
    const claude = closer(true);
    const codex = closer(false);
    await closeOwnedCatalogProcesses(db, claude, codex);
    await closeOwnedCatalogProcesses(db, claude, codex);
    expect(db.close).toHaveBeenCalledTimes(2);
    expect(claude.close).toHaveBeenCalledTimes(2);
    expect(codex.close).toHaveBeenCalledTimes(2);
  });
});

describe("bridge default-off publication", () => {
  const url = "file:///synthetic-workbench/index.html";

  async function openCodex(withAdapter: boolean) {
    const root = await area();
    const projectId = randomUUID();
    const bridge = new WorkbenchBridge(
      {
        call: async () => ({
          ok: true,
          value: {
            project: {
              id: projectId,
              rootPath: root,
              name: "合成项目",
              coordinatorMemberId: randomUUID(),
              createdAt: "2026-12-03T00:00:00.000Z",
            },
            members: [],
          },
        }),
      } as unknown as ConstructorParameters<typeof WorkbenchBridge>[0],
      new DirectoryLeases(),
      url,
      withAdapter
        ? {
            codexAdapter: {
              prepareSource: async () => ({
                ok: true,
                value: { available: false, reason: "not-integrated" },
              }),
              verifyScope: async () => null,
              listCursorPage: async () => ({
                ok: false,
                error: { code: "SERVICE_UNAVAILABLE", message: "x" },
              }),
            },
          }
        : {},
    );
    const sender = { mainFrame: { url } };
    bridge.addWindow(sender, async () => null, {
      isLive: () => true,
      confirmRead: async () => "cancelled",
      sendInvalidation: () => undefined,
    });
    const opened = value(
      await bridge.invoke(
        "openCatalog",
        { sender, senderFrame: sender.mainFrame },
        { projectId, n: 1 },
      ),
    ) as OpenCatalogOutcome;
    return opened.sources.find((state) => state.source === "codex");
  }

  it("publishes Codex as disabled when no reader is wired", async () => {
    expect(await openCodex(false)).toEqual({
      source: "codex",
      status: "unavailable",
      reason: "disabled",
      revision: 0,
    });
  });

  it("keeps the core state when a gated reader is wired", async () => {
    expect(await openCodex(true)).toEqual({
      source: "codex",
      status: "ungranted",
      reason: null,
      revision: 0,
    });
  });

  it("accepts the disabled reason only as an unavailable state", () => {
    const viewId = randomUUID();
    const notice = (status: string) => ({
      viewId,
      source: "codex",
      state: { source: "codex", status, reason: "disabled", revision: 1 },
    });
    expect(validateCatalogInvalidation(notice("unavailable")).ok).toBe(true);
    expect(validateCatalogInvalidation(notice("interrupted")).ok).toBe(false);
    // A port can never report it as a failure cause.
    expect(catalogFailureReason("disabled")).toBe("source-error");
  });
});

describe("renderer locate and hidden-parent hint", () => {
  const state = {
    source: "codex",
    status: "partial",
    reason: "partial-coverage",
    revision: 3,
  } as const;
  const row = (key: string, archived: "yes" | "no" = "no") => ({
    key,
    displayLabel: "019a0000 · 1",
    updatedAt: "2026-12-03T00:00:00.000Z",
    archived,
    kind: "session" as const,
    relation: "none" as const,
    parentKey: null,
  });

  it("selects a loaded row without toggling it off, and ignores unknown keys", () => {
    const parent = randomUUID();
    const loaded = { ...emptyObservation(state), rows: [row(parent)] };
    const located = reduceObservation(loaded, { type: "locate", key: parent });
    expect(located.selected).toBe(parent);
    expect(
      reduceObservation(located, { type: "locate", key: parent }).selected,
    ).toBe(parent);
    expect(
      reduceObservation(loaded, { type: "locate", key: randomUUID() }),
    ).toBe(loaded);
  });

  it("binds the hint to this source's observation and its parent key", () => {
    const parent = randomUUID();
    const loaded = {
      ...emptyObservation(state),
      authorized: true,
      rows: [row(parent, "yes")],
    };
    const hinted = reduceObservation(loaded, {
      type: "locate-hidden",
      key: parent,
    });
    expect(hinted.hiddenParent).toBe(parent);
    // Unknown keys do not create a hint.
    expect(
      reduceObservation(loaded, { type: "locate-hidden", key: randomUUID() }),
    ).toBe(loaded);
    // A successful locate replaces it.
    expect(
      reduceObservation(hinted, { type: "locate", key: parent }).hiddenParent,
    ).toBeNull();
    // An older or equal notice cannot disturb the current observation.
    const stale = reduceObservation(hinted, {
      type: "invalidate",
      state: { ...state, status: "interrupted", reason: "transport-lost" },
    });
    expect(stale.hiddenParent).toBe(parent);
    // A newer invalidation, a refresh and a revoke clear it with the rows.
    for (const event of [
      {
        type: "invalidate" as const,
        state: {
          source: "codex" as const,
          status: "ungranted" as const,
          reason: "capture-locked" as const,
          revision: 4,
        },
      },
      { type: "read-start" as const, mode: "refresh" as const },
      { type: "revoke-start" as const },
    ]) {
      const next = reduceObservation(hinted, event);
      expect(next.hiddenParent, event.type).toBeNull();
    }
  });
});
