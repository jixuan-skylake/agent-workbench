/**
 * P3 main-process Codex wiring helpers: the strict test gate, the private G3
 * sample file, the synthetic fixture, the native consent wording, project
 * restriction, the combined Quit barrier and the "default off" publication.
 *
 * Everything runs against temporary synthetic directories. The synthetic
 * client starts only tests/fixtures/fake-codex-helper.mjs (process.execPath),
 * never the official component, and never reads a real profile.
 */
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexBoundScope } from "../../src/catalog/catalog.js";
import { CODEX_COMPONENT } from "../../src/catalog/codex-binary.js";
import { WorkbenchBridge } from "../../src/main/bridge.js";
import {
  CODEX_G3_SPEC_FLAG,
  CODEX_SYNTHETIC_FLAG,
  closeOwnedCatalogProcesses,
  codexConsentOptions,
  readCodexG3Spec,
  readSyntheticCodexFixture,
  restrictCodexAdapterToProject,
  selectCodexCatalogMode,
  syntheticCodexClientOptions,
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

const helper = fileURLToPath(
  new URL("../fixtures/fake-codex-helper.mjs", import.meta.url),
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

describe("selectCodexCatalogMode", () => {
  const userData = "/private/var/aw-test/workbench";
  const base = {
    isPackaged: false,
    nodeEnv: "test",
    testUserData: userData,
    argv: [] as string[],
  };
  const fixtureArg = `${CODEX_SYNTHETIC_FLAG}/private/var/aw-test/codex/fixture.json`;
  const specArg = `${CODEX_G3_SPEC_FLAG}/Users/someone/private/g3.json`;

  it("is off without an explicit test flag, even inside the test gate", () => {
    expect(selectCodexCatalogMode(base)).toEqual({ kind: "off" });
  });

  it("never leaves off for a packaged app, a non-test env or an unsafe userData", () => {
    for (const input of [
      { ...base, argv: [fixtureArg], isPackaged: true },
      { ...base, argv: [specArg], isPackaged: true },
      { ...base, argv: [fixtureArg], nodeEnv: "production" },
      { ...base, argv: [specArg], nodeEnv: undefined },
      { ...base, argv: [fixtureArg], testUserData: undefined },
      { ...base, argv: [fixtureArg], testUserData: "relative/workbench" },
      { ...base, argv: [specArg], testUserData: "" },
    ])
      expect(selectCodexCatalogMode(input)).toEqual({ kind: "off" });
  });

  it("rejects ambiguous, repeated, relative or out-of-area flags", () => {
    for (const argv of [
      [fixtureArg, specArg],
      [fixtureArg, fixtureArg],
      [specArg, specArg],
      [`${CODEX_SYNTHETIC_FLAG}fixture.json`],
      [`${CODEX_G3_SPEC_FLAG}g3.json`],
      [`${CODEX_SYNTHETIC_FLAG}/elsewhere/fixture.json`],
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test`],
      [`${CODEX_SYNTHETIC_FLAG}/private/var/aw-test/../x/fixture.json`],
      [`${CODEX_G3_SPEC_FLAG}/Users/someone/../g3.json`],
    ])
      expect(selectCodexCatalogMode({ ...base, argv })).toEqual({
        kind: "off",
      });
  });

  it("selects exactly one gated construct", () => {
    expect(selectCodexCatalogMode({ ...base, argv: [fixtureArg] })).toEqual({
      kind: "synthetic",
      fixturePath: "/private/var/aw-test/codex/fixture.json",
      area: "/private/var/aw-test",
    });
    expect(selectCodexCatalogMode({ ...base, argv: [specArg] })).toEqual({
      kind: "g3-candidate",
      specPath: "/Users/someone/private/g3.json",
    });
  });
});

async function writePrivate(path: string, data: unknown, mode = 0o600) {
  await writeFile(path, JSON.stringify(data), { mode });
  await chmod(path, mode);
}

describe("readCodexG3Spec", () => {
  const sample = {
    threadId: "019a0000-0000-7000-8000-0000000000c1",
    updatedAt: "2026-12-03T00:00:00.000Z",
    archived: "no",
    kind: "session",
  };

  async function spec(extra: Record<string, unknown> = {}, mode = 0o600) {
    const dir = await area();
    const project = join(dir, "project");
    await mkdir(project);
    const file = join(dir, "g3.json");
    await writePrivate(
      file,
      {
        format: "agent-workbench-codex-g3-sample",
        version: 1,
        projectPath: project,
        samples: [sample],
        ...extra,
      },
      mode,
    );
    return { dir, project, file };
  }

  it("accepts only an owner-only file with the exact sample shape", async () => {
    const { project, file } = await spec();
    expect(await readCodexG3Spec(file)).toEqual({
      projectPath: project,
      samples: [sample],
    });
  });

  it("rejects group/other access, symlinks, oversize and unknown fields", async () => {
    const loose = await spec({}, 0o644);
    expect(await readCodexG3Spec(loose.file)).toBeUndefined();

    const linked = await spec();
    const link = join(linked.dir, "link.json");
    await symlink(linked.file, link);
    expect(await readCodexG3Spec(link)).toBeUndefined();

    // A self-declared approval, profile or command is never accepted.
    for (const extra of [
      { approved: true },
      { profile: "/tmp/other" },
      { binary: "/bin/sh" },
      { skipSignature: true },
    ]) {
      const bad = await spec(extra);
      expect(await readCodexG3Spec(bad.file)).toBeUndefined();
    }

    const big = await spec({ padding: "x".repeat(5000) });
    expect(await readCodexG3Spec(big.file)).toBeUndefined();
  });

  it("rejects a non-canonical project path and malformed samples", async () => {
    const { dir, project } = await spec();
    const alias = join(dir, "alias");
    await symlink(project, alias);
    for (const [projectPath, samples] of [
      [alias, [sample]],
      [`${project}/`, [sample]],
      ["relative", [sample]],
      [project, []],
      [project, [{ ...sample, threadId: "not-a-uuid" }]],
      [project, [{ ...sample, archived: "unknown" }]],
      [project, [{ ...sample, kind: "root" }]],
      [project, [{ ...sample, updatedAt: "yesterday" }]],
      [project, [{ ...sample, extra: 1 }]],
    ] as const) {
      const file = join(dir, `${randomUUID()}.json`);
      await writePrivate(file, {
        format: "agent-workbench-codex-g3-sample",
        version: 1,
        projectPath,
        samples,
      });
      expect(await readCodexG3Spec(file)).toBeUndefined();
    }
  });
});

/** A synthetic area laid out like the Electron runner prepares it. */
async function syntheticArea(scenario: Record<string, unknown> = {}) {
  const dir = await area();
  const home = join(dir, "home");
  const codexHome = join(home, ".codex");
  const appRoot = join(dir, "Fake.app");
  const executable = join(appRoot, "Contents", "MacOS", "codex");
  const helperScript = join(dir, "fake-codex-helper.mjs");
  const work = join(dir, "workbench", "codex-catalog");
  const project = join(dir, "project");
  await mkdir(codexHome, { recursive: true });
  await mkdir(join(appRoot, "Contents", "MacOS"), { recursive: true });
  await mkdir(work, { recursive: true, mode: 0o700 });
  await mkdir(project);
  await writeFile(executable, "synthetic");
  await writeFile(helperScript, await readFile(helper));
  await writeFile(join(codexHome, "state_5.sqlite"), "");
  await writeFile(
    join(codexHome, "fake-scenario.json"),
    JSON.stringify(scenario),
  );
  const fixtureFile = join(dir, "codex-fixture.json");
  await writePrivate(fixtureFile, { home, appRoot, executable, helperScript });
  return {
    dir,
    home,
    codexHome,
    appRoot,
    executable,
    work,
    project,
    fixtureFile,
  };
}

describe("synthetic fixture", () => {
  it("accepts only canonical paths inside the private test area", async () => {
    const s = await syntheticArea();
    const fixture = await readSyntheticCodexFixture({
      kind: "synthetic",
      fixturePath: s.fixtureFile,
      area: s.dir,
    });
    expect(fixture).toMatchObject({
      home: s.home,
      appRoot: s.appRoot,
      executable: s.executable,
      executableSize: 9n,
    });

    for (const patch of [
      { home: "/" },
      { home: tmpdir() },
      { executable: "/bin/sh" },
      { helperScript: helper },
      { appRoot: CODEX_COMPONENT.appRoot },
      { extra: "x" },
    ]) {
      const bad = join(s.dir, `${randomUUID()}.json`);
      await writePrivate(bad, {
        home: s.home,
        appRoot: s.appRoot,
        executable: s.executable,
        helperScript: join(s.dir, "fake-codex-helper.mjs"),
        ...patch,
      });
      expect(
        await readSyntheticCodexFixture({
          kind: "synthetic",
          fixturePath: bad,
          area: s.dir,
        }),
      ).toBeUndefined();
    }
  });

  it("runs only the owned fake helper and reads synthetic pages end to end", async () => {
    const s = await syntheticArea({
      server: {
        pages: {
          "active:": {
            result: {
              data: [
                {
                  id: "019a0000-0000-7000-8000-0000000000a1",
                  cwd: "PROJECT",
                  ephemeral: false,
                  updatedAt: 1_780_000_000,
                  source: "cli",
                  forkedFromId: null,
                  parentThreadId: null,
                  preview: "SENTINEL-PREVIEW",
                  name: "SENTINEL-NAME",
                },
              ],
              nextCursor: null,
            },
          },
        },
      },
    });
    // The fake answers rows for this exact cwd only.
    const scenario = JSON.parse(
      await readFile(join(s.codexHome, "fake-scenario.json"), "utf8"),
    );
    scenario.server.pages["active:"].result.data[0].cwd = s.project;
    await writeFile(
      join(s.codexHome, "fake-scenario.json"),
      JSON.stringify(scenario),
    );
    const fixture = await readSyntheticCodexFixture({
      kind: "synthetic",
      fixturePath: s.fixtureFile,
      area: s.dir,
    });
    expect(fixture).toBeDefined();
    const options = syntheticCodexClientOptions(fixture!, {
      clientVersion: "0.1.0",
      workRoot: s.work,
    });
    expect(options.enabled).toBe(true);
    expect(options.component?.executable).toBe(s.executable);
    expect(options.component?.version).toBe(CODEX_COMPONENT.version);
    // The fake launcher refuses any other file, including the official one.
    expect(() =>
      options.spawn!(CODEX_COMPONENT.executable, [], { cwd: s.dir, env: {} }),
    ).toThrow();

    const client = new CodexCatalogClient({
      ...options,
      environment: {},
      timeouts: { page: 3_000, initialize: 3_000, preflight: 3_000 },
    });
    cleanups.push(async () => void (await client.close()));
    const adapter = createCodexSourceAdapter(client);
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
    expect(prepared.codexReader).toEqual({
      kind: "bundled-cli",
      version: CODEX_COMPONENT.version,
    });
    const scope: CodexBoundScope = Object.freeze({
      ...project,
      source: "codex",
      sourceInstance: prepared.sourceInstance,
      codexReader: prepared.codexReader!,
      allowedRead: "codex-bundled-helper-indexed-thread-list",
    });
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
    expect(JSON.stringify(page)).not.toMatch(/SENTINEL/);
    session.abort();
    expect(await client.close()).toEqual({ exitObserved: true });
    const log = await readFile(join(s.codexHome, "fake-log.jsonl"), "utf8");
    // The owned fake saw a preflight, a server and a clean EOF.
    expect(log).toMatch(/"launch":"preflight"/);
    expect(log).toMatch(/"launch":"server"/);
    expect(log).toMatch(/"eof":true/);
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

describe("renderer locate", () => {
  const state = {
    source: "codex",
    status: "partial",
    reason: "partial-coverage",
    revision: 3,
  } as const;
  const row = (key: string) => ({
    key,
    displayLabel: "019a0000 · 1",
    updatedAt: "2026-12-03T00:00:00.000Z",
    archived: "no" as const,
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
});
