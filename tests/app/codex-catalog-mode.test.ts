/**
 * P3 main-process Codex wiring helpers: the strict test gate, the dedicated
 * synthetic area, the frozen fake helper and its owned spawn/exit journal,
 * the native consent wording, project restriction, the combined Quit barrier,
 * the "default off" publication and the renderer's per-source locate hint.
 *
 * Everything runs against temporary synthetic directories. The synthetic
 * client runs only the frozen tests/fixtures/fake-codex-catalog-helper.mjs
 * bytes (process.execPath -e), never the official component, and never reads
 * a real profile. Exit evidence comes from the parent's own ChildProcess
 * events recorded in the journal; no process table is scanned.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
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
  SYNTHETIC_HELPER_SHA256,
  TEST_USER_DATA_FLAG,
  closeOwnedCatalogProcesses,
  codexConsentOptions,
  loadFrozenSyntheticHelper,
  readSyntheticCodexFixture,
  restrictCodexAdapterToProject,
  selectCodexCatalogMode,
  syntheticCodexClientOptions,
  verifySyntheticArea,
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
import {
  readJsonLines,
  summarizeOwnedChildren,
} from "../ui/codex-owned-journal.ts";

const helper = fileURLToPath(
  new URL("../fixtures/fake-codex-catalog-helper.mjs", import.meta.url),
);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function area(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "aw-codex-mode-")));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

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
  });

  it("never leaves off for a packaged app, a non-test env or an unsafe userData", () => {
    for (const input of [
      { ...base, argv: [userDataArg, fixtureArg], isPackaged: true },
      { ...base, argv: [userDataArg, ...specArgs], isPackaged: true },
      { ...base, argv: [userDataArg, fixtureArg], nodeEnv: "production" },
      { ...base, argv: [userDataArg, ...specArgs], nodeEnv: undefined },
      { ...base, argv: [fixtureArg], testUserData: undefined },
      {
        ...base,
        argv: [`${TEST_USER_DATA_FLAG}relative/workbench`, fixtureArg],
        testUserData: "relative/workbench",
      },
    ])
      expect(selectCodexCatalogMode(input)).toEqual({ kind: "off" });
  });

  it("requires exactly one userData argument naming the same directory", () => {
    for (const argv of [
      [fixtureArg],
      [userDataArg, userDataArg, fixtureArg],
      [userDataArg, `${TEST_USER_DATA_FLAG}/other/workbench`, fixtureArg],
      [`${TEST_USER_DATA_FLAG}/other/workbench`, fixtureArg],
    ])
      expect(selectCodexCatalogMode({ ...base, argv })).toEqual({
        kind: "off",
      });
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
      // The fixture must sit directly in the area, not deeper.
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test/sub/codex-fixture.json`],
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test`],
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test/../x/codex-fixture.json`],
    ])
      expect(
        selectCodexCatalogMode({ ...base, argv: [userDataArg, ...extra] }),
      ).toEqual({ kind: "off" });
  });

  it("selects exactly one gated construct", () => {
    expect(
      selectCodexCatalogMode({ ...base, argv: [userDataArg, fixtureArg] }),
    ).toEqual({
      kind: "synthetic",
      fixturePath: "/private/var/aw-test/codex-fixture.json",
      area: "/private/var/aw-test",
      userData,
    });
    expect(
      selectCodexCatalogMode({ ...base, argv: [userDataArg, ...specArgs] }),
    ).toEqual({
      kind: "g3-candidate",
      specPath: "/Users/someone/private/g3.json",
      specSha256: sha,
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
  const mode = {
    kind: "synthetic" as const,
    fixturePath: fixtureFile,
    area: dir,
    userData,
  };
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
    mode,
  };
}

describe("dedicated synthetic area", () => {
  it("accepts an owner-only canonical area with its own userData", async () => {
    const s = await syntheticArea();
    expect(await verifySyntheticArea(s.mode)).toBe(true);
  });

  it("refuses shared, linked or loosely permitted areas", async () => {
    const s = await syntheticArea();
    await chmod(s.dir, 0o755);
    expect(await verifySyntheticArea(s.mode)).toBe(false);
    await chmod(s.dir, 0o700);
    await chmod(s.userData, 0o755);
    expect(await verifySyntheticArea(s.mode)).toBe(false);
    await chmod(s.userData, 0o700);

    const linked = join(await area(), "link-area");
    await symlink(s.dir, linked);
    expect(
      await verifySyntheticArea({
        ...s.mode,
        area: linked,
        userData: join(linked, "workbench"),
        fixturePath: join(linked, "codex-fixture.json"),
      }),
    ).toBe(false);
    // userData must be a real directory directly inside the area.
    expect(
      await verifySyntheticArea({
        ...s.mode,
        userData: join(s.dir, "missing"),
      }),
    ).toBe(false);
    expect(
      await verifySyntheticArea({
        ...s.mode,
        area: "/",
        userData: "/workbench",
      }),
    ).toBe(false);
    expect(
      await verifySyntheticArea({
        ...s.mode,
        area: homedir(),
        userData: join(homedir(), "workbench"),
      }),
    ).toBe(false);
  });
});

describe("synthetic fixture", () => {
  it("accepts only an exact 0600 file with three canonical in-area paths", async () => {
    const s = await syntheticArea();
    expect(await readSyntheticCodexFixture(s.mode)).toMatchObject({
      home: s.home,
      appRoot: s.appRoot,
      executable: s.executable,
      executableSize: 9n,
    });

    for (const patch of [
      { home: "/" },
      { home: tmpdir() },
      { home: s.userData },
      { executable: "/bin/sh" },
      { appRoot: CODEX_COMPONENT.appRoot },
      // A script path is never accepted from the fixture any more.
      { helperScript: join(s.dir, "other.mjs") },
    ]) {
      const bad = join(s.dir, `${randomUUID()}.json`);
      await writePrivate(bad, {
        home: s.home,
        appRoot: s.appRoot,
        executable: s.executable,
        ...patch,
      });
      expect(
        await readSyntheticCodexFixture({ ...s.mode, fixturePath: bad }),
      ).toBeUndefined();
    }
    for (const mode of [0o400, 0o640, 0o644]) {
      const loose = join(s.dir, `${mode}.json`);
      await writePrivate(
        loose,
        { home: s.home, appRoot: s.appRoot, executable: s.executable },
        mode,
      );
      expect(
        await readSyntheticCodexFixture({ ...s.mode, fixturePath: loose }),
      ).toBeUndefined();
    }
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

describe("synthetic client with the owned journal", () => {
  async function client(options: Record<string, unknown> = {}) {
    const s = await syntheticArea(options);
    const fixture = await readSyntheticCodexFixture(s.mode);
    const helperSource = await loadFrozenSyntheticHelper(helper);
    expect(fixture && helperSource).toBeTruthy();
    const journal = join(s.dir, "codex-owned-children.jsonl");
    const opts = syntheticCodexClientOptions(fixture!, {
      clientVersion: "0.1.0",
      workRoot: s.work,
      helperSource: helperSource!,
      journalPath: journal,
    });
    const c = new CodexCatalogClient({
      ...opts,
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
    cleanups.push(async () => void (await c.close()));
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
    return { s, c, adapter, scope, journal, opts };
  }

  it("refuses to start any file other than the synthetic fixture", async () => {
    const { opts, s } = await client();
    expect(() =>
      opts.spawn!(CODEX_COMPONENT.executable, [], { cwd: s.dir, env: {} }),
    ).toThrow();
  });

  it("reads frozen pages and records the parent's real exit events", async () => {
    const { c, adapter, scope, journal, s } = await client();
    const session = new AbortController();
    const page = value(
      await adapter.listCursorPage(
        scope,
        { lane: "active", cursor: null },
        25,
        session.signal,
      ),
    );
    expect(page.rows).toHaveLength(1);
    expect(page.nextCursor).toBe("a1");
    expect(JSON.stringify(page)).not.toMatch(/SENTINEL/);
    // The server is still alive and idle: spawned, not exited.
    const during = await readJsonLines(journal);
    if (during.status !== "ok") throw new Error(during.status);
    expect(summarizeOwnedChildren(during.entries)).toMatchObject({
      spawned: 2,
      exited: 1,
      unexited: 1,
    });
    expect(await c.close()).toEqual({ exitObserved: true });
    const after = await readJsonLines(journal);
    if (after.status !== "ok") throw new Error(after.status);
    expect(summarizeOwnedChildren(after.entries)).toMatchObject({
      spawned: 2,
      exited: 2,
      unexited: 0,
    });
    const log = await readJsonLines(join(s.codexHome, "fake-log.jsonl"));
    if (log.status !== "ok") throw new Error(log.status);
    expect(log.entries.some((entry) => entry.eof === true)).toBe(true);
  });

  it("records SIGKILL when the helper ignores EOF and TERM", async () => {
    const { c, adapter, scope, journal } = await client({
      onEof: "ignore",
      onTerm: "ignore",
    });
    const session = new AbortController();
    value(
      await adapter.listCursorPage(
        scope,
        { lane: "active", cursor: null },
        25,
        session.signal,
      ),
    );
    expect(await c.close()).toEqual({ exitObserved: true });
    const after = await readJsonLines(journal);
    if (after.status !== "ok") throw new Error(after.status);
    const summary = summarizeOwnedChildren(after.entries);
    expect(summary).toMatchObject({ exited: 2, unexited: 0 });
    expect(summary!.signals).toContain("SIGKILL");
  });
});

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
      "不读取会话正文",
      "名称或预览片段",
      "丢弃",
      "短暂进入本机内存",
      "当前账号可见",
      "旧版共享",
      "API Key",
      "不是账号隔离",
      "载入登录和配置",
      "可能联网",
      "诊断日志",
      "系统技能",
      "installation_id",
      "组织强制功能",
      "遥测",
      "不读取配置、环境变量、凭据或私有数据库内容",
      "不是强物理或系统级写隔离",
      "撤回读取权限",
    ])
      expect(detail).toContain(required);
    expect(detail).not.toMatch(/从未进入内存|零读取|零留存|账号专属/);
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
