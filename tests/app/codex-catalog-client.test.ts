/**
 * The main-process Codex client against real synthetic child processes
 * (tests/fixtures/fake-codex-helper.mjs run by process.execPath) and an
 * in-memory component gate. No official component is read or executed and no
 * real profile is touched: home, CODEX_HOME, the state file and the work root
 * are all temporary synthetic directories. Expected frames follow the pinned
 * schema (manifest 446f2dab…) and the approved G1 launch spec.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  mkdir,
  lstat,
  mkdtemp,
  readFile,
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
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCodexSystem,
  type CodexComponent,
} from "../../src/catalog/codex-binary.js";
import type { CodexBoundScope } from "../../src/catalog/catalog.js";
import {
  CODEX_OPT_OUT_NOTIFICATIONS,
  type CodexPosition,
} from "../../src/catalog/codex-protocol.js";
import {
  codexPreflightArgv,
  codexServerArgv,
} from "../../src/catalog/codex-startup.js";
import { WorkbenchBridge } from "../../src/main/bridge.js";
import { createCodexSourceAdapter } from "../../src/main/catalog-ports.js";
import { DirectoryLeases } from "../../src/main/directories.js";
import {
  CodexCatalogClient,
  type CodexChild,
  type CodexTimeouts,
} from "../../src/main/codex-catalog-client.js";

// Keep the real filesystem. Only the partial-allocation test scripts the two
// mkdtemp results, without adding a production option for failure injection.
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, mkdtemp: vi.fn(fs.mkdtemp) };
});

const fixture = fileURLToPath(
  new URL("../fixtures/fake-codex-helper.mjs", import.meta.url),
);
const version = "0.171.0-alpha.13";
const team = "2DC432GLL2";
const secret = "SENTINEL-CONFIG-WARNING-BODY";
const fast: Partial<CodexTimeouts> = {
  preflight: 3_000,
  initialize: 3_000,
  page: 2_000,
  idle: 10_000,
  lifetime: 30_000,
  eof: 1_000,
  term: 1_000,
  kill: 1_000,
};
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function exited(child: ChildProcess | CodexChild): Promise<unknown> {
  const real = child as ChildProcess;
  if (real.exitCode !== null || real.signalCode !== null)
    return Promise.resolve();
  return once(child as EventEmitter, "exit");
}

interface WorldOptions {
  scenario?: Record<string, unknown>;
  timeouts?: Partial<CodexTimeouts>;
  enabled?: boolean;
  environment?: object;
  spawn?: ConstructorParameters<typeof CodexCatalogClient>[0]["spawn"];
  /** Runs before each metadata lookup; tests use it to pause at a step. */
  beforeLstat?: (path: string) => Promise<void> | void;
}

async function world(options: WorldOptions = {}) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "aw-codex-client-")),
  );
  const home = join(root, "home");
  const codexHome = join(home, ".codex");
  const project = join(root, "project");
  const work = join(root, "work");
  const app = join(root, "Fake.app");
  const executable = join(app, "Contents", "MacOS", "codex");
  await mkdir(codexHome, { recursive: true });
  await mkdir(project);
  await mkdir(work, { mode: 0o700 });
  await mkdir(join(app, "Contents", "MacOS"), { recursive: true });
  await writeFile(executable, "fake");
  await writeFile(join(codexHome, "state_5.sqlite"), "");
  await writeFile(
    join(codexHome, "fake-scenario.json"),
    JSON.stringify({ server: { secret }, ...(options.scenario ?? {}) }),
  );
  const component: CodexComponent = {
    appRoot: app,
    bundle: app,
    executable,
    version,
    sha256: "f".repeat(64),
    size: 4n,
    teamId: team,
  };
  const gate = {
    digest: component.sha256,
    lstats: 0,
  };
  const real = createCodexSystem();
  const system = {
    ...real,
    lstat: async (path: string) => {
      gate.lstats++;
      await options.beforeLstat?.(path);
      return real.lstat(path);
    },
    sha256: async () => gate.digest,
    codesign: async () => ({ strict: true, teamId: team }),
  };
  const spawns: Array<{
    file: string;
    args: readonly string[];
    options: { cwd: string; env: Record<string, string> };
  }> = [];
  const children: Array<ChildProcess | CodexChild> = [];
  const spawn =
    options.spawn ??
    ((
      file: string,
      args: readonly string[],
      spawnOptions: { cwd: string; env: Record<string, string> },
    ) => {
      const child = nodeSpawn(process.execPath, [fixture, ...args], {
        cwd: spawnOptions.cwd,
        env: spawnOptions.env,
        stdio: "pipe",
      });
      children.push(child);
      return child;
    });
  const client = new CodexCatalogClient({
    enabled: options.enabled ?? true,
    clientVersion: "0.1.0",
    workRoot: work,
    home: () => home,
    environment: options.environment ?? {},
    system,
    component,
    spawn: (file, args, spawnOptions) => {
      spawns.push({ file, args, options: spawnOptions });
      return spawn(file, args, spawnOptions);
    },
    timeouts: { ...fast, ...(options.timeouts ?? {}) },
  });
  const lost: Array<{ session: AbortSignal; reason: string }> = [];
  client.setSessionLostListener((session, reason) =>
    lost.push({ session, reason }),
  );
  cleanups.push(async () => {
    await client.close();
    await Promise.all(children.map((child) => exited(child)));
    await rm(root, { recursive: true, force: true });
  });

  const directoryIdentity = {
    selectedPath: project,
    canonicalPath: project,
    device: "1",
    inode: "2",
  };
  async function scope(dir = project): Promise<CodexBoundScope> {
    const prepared = await client.prepareSource(
      { projectId: "ab000000-0000-4000-8000-000000000001", directoryIdentity },
      new AbortController().signal,
    );
    if (!prepared.ok || !prepared.value.available)
      throw new Error(JSON.stringify(prepared));
    return Object.freeze({
      projectId: "ab000000-0000-4000-8000-000000000001",
      directoryIdentity: {
        ...directoryIdentity,
        selectedPath: dir,
        canonicalPath: dir,
      },
      source: "codex",
      sourceInstance: Object.freeze({ ...prepared.value.sourceInstance }),
      codexReader: Object.freeze({ kind: "bundled-cli", version }),
      allowedRead: "codex-bundled-helper-indexed-thread-list",
    } as const);
  }
  const page = (
    target: CodexBoundScope,
    session: AbortSignal,
    position: CodexPosition = { lane: "active", cursor: null },
    limit = 25,
  ) => client.listCursorPage(target, position, limit, session);
  async function log() {
    const text = await readFile(
      join(codexHome, "fake-log.jsonl"),
      "utf8",
    ).catch(() => "");
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  const frames = async () =>
    (await log()).flatMap((entry) =>
      "frame" in entry ? [entry.frame as Record<string, unknown>] : [],
    );
  return {
    root,
    home,
    codexHome,
    project,
    work,
    component,
    gate,
    client,
    spawns,
    children,
    lost,
    scope,
    page,
    log,
    frames,
  };
}

function thread(id: string, cwd: string) {
  return {
    id,
    cwd,
    ephemeral: false,
    updatedAt: 1_780_000_000,
    createdAt: 1_780_000_000,
    source: "cli",
    forkedFromId: null,
    parentThreadId: null,
    sessionId: id,
    preview: "预览😀 never read",
    name: null,
    status: { type: "notLoaded" },
    turns: [],
    cliVersion: version,
    modelProvider: "openai",
    projectId: null,
  };
}
const idA = "019a0000-0000-7000-8000-00000000000a";
const idB = "019a0000-0000-7000-8000-00000000000b";

describe("admission and preparation", () => {
  it("stays closed by default without touching the component or profile", async () => {
    const w = await world({ enabled: false });
    const prepared = await w.client.prepareSource(
      {
        projectId: "ab000000-0000-4000-8000-000000000001",
        directoryIdentity: {
          selectedPath: w.project,
          canonicalPath: w.project,
          device: "1",
          inode: "2",
        },
      },
      new AbortController().signal,
    );
    expect(prepared).toEqual({
      ok: true,
      value: { available: false, reason: "not-integrated" },
    });
    expect(w.gate.lstats).toBe(0);
    expect(w.spawns).toEqual([]);
  });

  it("prepares from metadata only and binds the canonical default profile", async () => {
    const w = await world();
    const scope = await w.scope();
    expect(scope.sourceInstance.configRoot).toBe(w.codexHome);
    expect(scope.sourceInstance.device).toMatch(/^\d+$/);
    expect(scope.sourceInstance.inode).toMatch(/^\d+$/);
    expect(w.spawns).toEqual([]);
    expect(await w.client.verifyScope(scope)).toBe(null);
    expect(w.spawns).toEqual([]);
  });

  it("refuses an unproven profile, component or alternative location before any process", async () => {
    const cases: Array<
      [
        string,
        (w: Awaited<ReturnType<typeof world>>) => Promise<void>,
        string,
        WorldOptions?,
      ]
    > = [
      [
        "sqlite env key",
        async () => {},
        "scope-unverified",
        { environment: { CODEX_SQLITE_HOME: "" } },
      ],
      [
        "thread store env key",
        async () => {},
        "scope-unverified",
        { environment: { CODEX_THREAD_STORE: "x" } },
      ],
      [
        "missing state",
        async (w) => rm(join(w.codexHome, "state_5.sqlite")),
        "scope-unverified",
      ],
      [
        "state directory",
        async (w) => {
          await rm(join(w.codexHome, "state_5.sqlite"));
          await mkdir(join(w.codexHome, "state_5.sqlite"));
        },
        "scope-unverified",
      ],
      [
        "state symlink",
        async (w) => {
          await writeFile(join(w.root, "elsewhere.sqlite"), "");
          await rm(join(w.codexHome, "state_5.sqlite"));
          await symlink(
            join(w.root, "elsewhere.sqlite"),
            join(w.codexHome, "state_5.sqlite"),
          );
        },
        "scope-unverified",
      ],
      [
        "profile symlink",
        async (w) => {
          await rename(w.codexHome, join(w.root, "moved-codex"));
          await symlink(join(w.root, "moved-codex"), w.codexHome);
        },
        "scope-unverified",
      ],
      [
        "component hash",
        async (w) => {
          w.gate.digest = "0".repeat(64);
        },
        "endpoint-unavailable",
      ],
    ];
    for (const [name, change, reason, options] of cases) {
      const w = await world(options);
      await change(w);
      const prepared = await w.client.prepareSource(
        {
          projectId: "ab000000-0000-4000-8000-000000000001",
          directoryIdentity: {
            selectedPath: w.project,
            canonicalPath: w.project,
            device: "1",
            inode: "2",
          },
        },
        new AbortController().signal,
      );
      expect(prepared, name).toEqual({
        ok: true,
        value: { available: false, reason },
      });
      expect(w.spawns, name).toEqual([]);
    }
  });
});

describe("owned helper", () => {
  it("reuses one helper for both lanes and sends only the pinned frames", async () => {
    const w = await world();
    await writeFile(
      join(w.codexHome, "fake-scenario.json"),
      JSON.stringify({
        server: {
          secret,
          pages: {
            "active:": {
              result: { data: [thread(idA, w.project)], nextCursor: "c1" },
            },
            "active:c1": { result: { data: [], nextCursor: null } },
            "archived:": {
              result: { data: [thread(idB, w.project)], nextCursor: null },
            },
          },
        },
      }),
    );
    const scope = await w.scope();
    const session = new AbortController();
    const first = await w.page(scope, session.signal);
    expect(first).toEqual({
      ok: true,
      value: {
        rawCount: 1,
        excluded: 0,
        nextCursor: "c1",
        rows: [
          {
            uuid: idA,
            updatedAt: "2026-05-28T20:26:40.000Z",
            kind: "session",
            relation: "none",
            parentUuid: null,
          },
        ],
      },
    });
    expect(
      (await w.page(scope, session.signal, { lane: "active", cursor: "c1" }))
        .ok,
    ).toBe(true);
    const last = await w.page(scope, session.signal, {
      lane: "archived",
      cursor: null,
    });
    expect(last.ok && last.value.rows.map((row) => row.uuid)).toEqual([idB]);

    expect(w.spawns).toHaveLength(2);
    const [pre, server] = w.spawns;
    expect(pre!.file).toBe(w.component.executable);
    expect(server!.file).toBe(w.component.executable);
    expect(pre!.args).toEqual(codexPreflightArgv(w.codexHome));
    expect(server!.args).toEqual(codexServerArgv(w.codexHome));
    expect(server!.options).toEqual(pre!.options);
    const { cwd, env } = server!.options;
    expect({ ...env }).toEqual({
      HOME: w.home,
      CODEX_HOME: w.codexHome,
      TMPDIR: env.TMPDIR,
      PATH: "/usr/bin:/bin",
      LANG: "C",
      CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: "1",
    });
    expect(cwd.startsWith(`${w.work}/`)).toBe(true);
    expect(env.TMPDIR!.startsWith(`${w.work}/`)).toBe(true);
    expect(env.TMPDIR).not.toBe(cwd);
    const launches = (await w.log()).filter((entry) => "launch" in entry);
    expect(launches.map((entry) => entry.cwdEntries)).toEqual([[], []]);

    const sent = await w.frames();
    expect(sent.map((frame) => frame.method)).toEqual([
      "initialize",
      "initialized",
      "thread/list",
      "thread/list",
      "thread/list",
    ]);
    expect(sent[0]).toEqual({
      id: 0,
      method: "initialize",
      params: {
        clientInfo: {
          name: "agent_workbench",
          title: "Agent Workbench",
          version: "0.1.0",
        },
        capabilities: {
          experimentalApi: false,
          explicitGatewayOauth: true,
          optOutNotificationMethods: [...CODEX_OPT_OUT_NOTIFICATIONS],
        },
      },
    });
    const list = (archived: boolean, cursor: string | null, id: number) => ({
      id,
      method: "thread/list",
      params: {
        cwd: w.project,
        useStateDbOnly: true,
        currentAccountOnly: true,
        modelProviders: [],
        sourceKinds: [
          "cli",
          "vscode",
          "exec",
          "appServer",
          "subAgent",
          "unknown",
        ],
        archived,
        limit: 25,
        sortKey: "created_at",
        sortDirection: "desc",
        cursor,
      },
    });
    expect(sent.slice(2)).toEqual([
      list(false, null, 1),
      list(false, "c1", 2),
      list(true, null, 3),
    ]);

    // A normal end aborts the session: an expected stop, not a lost session.
    session.abort();
    await exited(w.children[1]!);
    expect((await w.log()).some((entry) => entry.eof === true)).toBe(true);
    expect(w.lost).toEqual([]);
    await expect.poll(() => readdir(w.work)).toEqual([]);
  });

  it("runs no server when the strict startup-config check is not proven", async () => {
    const good = {
      appServerVersion: version,
      configRequirements: { requirements: null },
    };
    const variants: Array<[string, Record<string, unknown>]> = [
      [
        "other version",
        {
          stdout: `${JSON.stringify({ ...good, appServerVersion: "0.172.0" })}\n`,
        },
      ],
      [
        "error",
        {
          stdout: `${JSON.stringify({ ...good, error: { message: secret } })}\n`,
        },
      ],
      [
        "two lines",
        { stdout: `${JSON.stringify(good)}\n${JSON.stringify(good)}\n` },
      ],
      [
        "forced plugins",
        {
          stdout: `${JSON.stringify({ ...good, configRequirements: { requirements: { sqliteHome: null, featureRequirements: { plugins: true }, otel: null, allowRemoteControl: null, logDir: null } } })}\n`,
        },
      ],
      ["non-zero exit", { exit: 1 }],
      ["no exit", { hang: true }],
    ];
    for (const [name, preflight] of variants) {
      const w = await world({
        scenario: { preflight },
        timeouts: { preflight: 300, eof: 100, term: 300 },
      });
      const scope = await w.scope();
      const result = await w.page(scope, new AbortController().signal);
      expect(result, name).toMatchObject({
        ok: false,
        error: { reason: "scope-unverified" },
      });
      expect(w.spawns, name).toHaveLength(1);
      await exited(w.children[0]!);
      expect(JSON.stringify(result)).not.toContain(secret);
      await expect.poll(() => readdir(w.work)).toEqual([]);
    }
  });

  it("re-checks the component and profile before launch and after each page", async () => {
    const changed = await world();
    const scope = await changed.scope();
    changed.gate.digest = "0".repeat(64);
    await utimes(
      changed.component.executable,
      new Date(),
      new Date(Date.now() + 5_000),
    );
    expect(
      await changed.page(scope, new AbortController().signal),
    ).toMatchObject({
      ok: false,
      error: { reason: "endpoint-unavailable" },
    });
    expect(changed.spawns).toEqual([]);

    const replaced = await world({
      scenario: {
        server: {
          secret,
          pages: { "active:": { result: { data: [], nextCursor: "c1" } } },
        },
      },
    });
    const bound = await replaced.scope();
    const session = new AbortController();
    expect((await replaced.page(bound, session.signal)).ok).toBe(true);
    // Replace the existing index file: same name, new identity. Deleting the
    // file and recreating it under the same name does not guarantee a new
    // inode (a filesystem may reuse the freed one, which would leave the
    // identity unchanged and silently void this scenario). So the new empty
    // file is created exclusively in the same directory while the old one
    // still exists, and then renamed over it. The explicit dev/ino assertions
    // prove the precondition actually holds before the client is exercised.
    const statePath = join(replaced.codexHome, "state_5.sqlite");
    const stagedPath = join(replaced.codexHome, "state_5.replacement");
    const before = await lstat(statePath, { bigint: true });
    await writeFile(stagedPath, "", { flag: "wx" });
    await rename(stagedPath, statePath);
    const after = await lstat(statePath, { bigint: true });
    expect(after.dev).toBe(before.dev);
    expect(after.ino).not.toBe(before.ino);
    expect(
      await replaced.page(bound, session.signal, {
        lane: "active",
        cursor: "c1",
      }),
    ).toMatchObject({ ok: false, error: { reason: "scope-unverified" } });
    await exited(replaced.children[1]!);

    const moved = await world();
    const stale = await moved.scope();
    await rename(moved.codexHome, join(moved.root, "old-codex"));
    await mkdir(moved.codexHome);
    await writeFile(join(moved.codexHome, "state_5.sqlite"), "");
    expect(await moved.page(stale, new AbortController().signal)).toMatchObject(
      {
        ok: false,
        error: { reason: "scope-unverified" },
      },
    );
    expect(moved.spawns).toEqual([]);
  });

  it("times out initialize, a page and an idle reader with the exact session", async () => {
    const init = await world({
      scenario: { server: { initialize: "silent" } },
      timeouts: { initialize: 300 },
    });
    expect(
      await init.page(await init.scope(), new AbortController().signal),
    ).toMatchObject({
      ok: false,
      error: { reason: "timeout" },
    });
    await exited(init.children[1]!);

    const silent = await world({
      scenario: { server: { pages: { "active:": { behavior: "silent" } } } },
      timeouts: { page: 300 },
    });
    expect(
      await silent.page(await silent.scope(), new AbortController().signal),
    ).toMatchObject({
      ok: false,
      error: { reason: "timeout" },
    });
    expect(silent.lost).toEqual([]);

    const idle = await world({
      scenario: {
        server: {
          pages: { "active:": { result: { data: [], nextCursor: "c1" } } },
        },
      },
      timeouts: { idle: 200 },
    });
    const scope = await idle.scope();
    const session = new AbortController();
    expect((await idle.page(scope, session.signal)).ok).toBe(true);
    await exited(idle.children[1]!);
    expect(idle.lost).toEqual([{ session: session.signal, reason: "timeout" }]);
    // The vendor cursor belonged to the stopped helper: never replay it.
    expect(
      await idle.page(scope, session.signal, { lane: "active", cursor: "c1" }),
    ).toMatchObject({
      ok: false,
      error: { reason: "transport-lost" },
    });
    expect(idle.spawns).toHaveLength(2);
  });

  it("stops on configWarning from its method alone, during a page or idle", async () => {
    const during = await world({
      scenario: {
        server: {
          secret,
          pages: { "active:": { behavior: "config-warning" } },
        },
      },
    });
    const result = await during.page(
      await during.scope(),
      new AbortController().signal,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { reason: "source-error" },
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(during.lost).toEqual([]);

    const idle = await world({
      scenario: {
        server: {
          secret,
          pages: { "active:": { result: { data: [], nextCursor: "c1" } } },
          afterList: { at: 1, emit: "config-warning" },
        },
      },
    });
    const session = new AbortController();
    expect((await idle.page(await idle.scope(), session.signal)).ok).toBe(true);
    await exited(idle.children[1]!);
    expect(idle.lost).toEqual([
      { session: session.signal, reason: "source-error" },
    ]);
    expect(JSON.stringify(idle.lost)).not.toContain(secret);

    const init = await world({
      scenario: { server: { secret, initialize: "config-warning" } },
    });
    expect(
      await init.page(await init.scope(), new AbortController().signal),
    ).toMatchObject({
      ok: false,
      error: { reason: "source-error" },
    });
  });

  it("fails closed on protocol violations and never answers a server request", async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["wrong id", { initialize: "wrong-id" }, "invalid-response"],
      ["server request", { initialize: "server-request" }, "invalid-response"],
      ["notification flood", { initialize: "flood" }, "invalid-response"],
      ["oversize line", { initialize: "oversize" }, "invalid-response"],
      ["invalid utf-8", { initialize: "bad-utf8" }, "invalid-response"],
      ["other home", { initialize: "bad-home" }, "endpoint-unavailable"],
      ["other version", { userAgent: "codex/0.172.0" }, "endpoint-unavailable"],
      ["exit during initialize", { initialize: "exit" }, "transport-lost"],
      ["stderr flood", { initialize: "stderr-flood" }, "invalid-response"],
      [
        "exit during page",
        { pages: { "active:": { behavior: "exit" } } },
        "transport-lost",
      ],
      [
        "rpc error",
        { pages: { "active:": { error: -32600 } } },
        "source-error",
      ],
    ];
    for (const [name, server, reason] of cases) {
      const w = await world({ scenario: { server: { secret, ...server } } });
      const result = await w.page(
        await w.scope(),
        new AbortController().signal,
      );
      expect(result, name).toMatchObject({ ok: false, error: { reason } });
      expect(JSON.stringify(result), name).not.toContain(secret);
      if (name === "server request")
        expect((await w.frames()).some((frame) => frame.id === 77)).toBe(false);
      await exited(w.children[1]!);
    }
  });

  it("reassembles fragmented frames with split multi-byte characters", async () => {
    const w = await world();
    // Rows carry an unread non-ASCII preview; byte-wise delivery splits it.
    await writeFile(
      join(w.codexHome, "fake-scenario.json"),
      JSON.stringify({
        server: {
          initialize: "fragment",
          pages: {
            "active:": {
              behavior: "fragment",
              result: { data: [thread(idA, w.project)], nextCursor: null },
            },
          },
        },
      }),
    );
    const result = await w.page(await w.scope(), new AbortController().signal);
    expect(result.ok && result.value.rows.map((row) => row.uuid)).toEqual([
      idA,
    ]);
  });
});

describe("stop barrier", () => {
  it("escalates EOF to SIGTERM and SIGKILL on the owned handle only", async () => {
    for (const [server, signal] of [
      [{ onEof: "ignore" }, "SIGTERM"],
      [{ onEof: "ignore", onTerm: "ignore" }, "SIGKILL"],
    ] as const) {
      const w = await world({
        scenario: { server },
        timeouts: { eof: 200, term: 200, kill: 2_000 },
      });
      const session = new AbortController();
      expect((await w.page(await w.scope(), session.signal)).ok).toBe(true);
      const child = w.children[1] as ChildProcess;
      session.abort();
      await exited(child);
      expect(child.signalCode, JSON.stringify(server)).toBe(signal);
    }
  });

  it("keeps admission closed while an owned handle never reports exit", async () => {
    const signals: string[] = [];
    let fake: EventEmitter | undefined;
    const w = await world({
      timeouts: { preflight: 100, eof: 50, term: 50, kill: 50 },
      spawn: () => {
        const child = Object.assign(new EventEmitter(), {
          pid: 4242,
          stdin: new PassThrough(),
          stdout: new PassThrough(),
          stderr: new PassThrough(),
          kill(signal: string) {
            signals.push(signal);
            return true;
          },
        });
        fake = child;
        return child as unknown as CodexChild;
      },
    });
    const scope = await w.scope();
    expect((await w.page(scope, new AbortController().signal)).ok).toBe(false);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    // Another session cannot replace the unexited handle.
    expect(await w.page(scope, new AbortController().signal)).toMatchObject({
      ok: false,
      error: { reason: "service-unavailable" },
    });
    expect(w.spawns).toHaveLength(1);
    expect(await w.client.close()).toEqual({ exitObserved: false });
    expect(signals.at(-1)).toBe("SIGKILL");
    fake!.emit("exit", null, "SIGKILL");
    expect(await w.client.close()).toEqual({ exitObserved: true });
    expect(w.spawns).toHaveLength(1);
  });
});

describe("sessions and scopes", () => {
  it("never kills a healthy reader for another session and admits it after exit", async () => {
    const w = await world({
      scenario: {
        server: {
          pages: {
            "active:": { result: { data: [], nextCursor: "c1" } },
            "active:c1": { result: { data: [], nextCursor: null } },
          },
        },
      },
    });
    const scopeA = await w.scope();
    const other = join(w.root, "other-project");
    await mkdir(other);
    const scopeB = await w.scope(other);
    const a = new AbortController();
    const b = new AbortController();
    expect((await w.page(scopeA, a.signal)).ok).toBe(true);
    expect(await w.page(scopeB, b.signal)).toMatchObject({
      ok: false,
      error: { reason: "service-unavailable" },
    });
    expect((w.children[1] as ChildProcess).exitCode).toBe(null);
    expect(
      (await w.page(scopeA, a.signal, { lane: "active", cursor: "c1" })).ok,
    ).toBe(true);
    a.abort();
    const second = await w.page(scopeB, b.signal);
    expect(second.ok).toBe(true);
    expect(w.spawns).toHaveLength(4);
    expect((w.children[1] as ChildProcess).exitCode).toBe(0);
    const lists = (await w.frames()).filter(
      (frame) => frame.method === "thread/list",
    );
    expect((lists.at(-1)!.params as { cwd: string }).cwd).toBe(other);
    expect(w.lost).toEqual([]);
  });

  it("admits only one of two sessions that start at the same moment", async () => {
    const w = await world();
    const scopeA = await w.scope();
    const other = join(w.root, "other-project");
    await mkdir(other);
    const scopeB = await w.scope(other);
    const [first, second] = await Promise.all([
      w.page(scopeA, new AbortController().signal),
      w.page(scopeB, new AbortController().signal),
    ]);
    expect([first.ok, second.ok]).toEqual([true, false]);
    expect(second).toMatchObject({ error: { reason: "service-unavailable" } });
    expect(w.spawns).toHaveLength(2);
  });

  it("reports an unexpected idle exit for the exact session only", async () => {
    const w = await world({
      scenario: {
        server: {
          pages: { "active:": { result: { data: [], nextCursor: "c1" } } },
          afterList: { at: 1, emit: "exit" },
        },
      },
    });
    const session = new AbortController();
    expect((await w.page(await w.scope(), session.signal)).ok).toBe(true);
    await exited(w.children[1]!);
    expect(w.lost).toEqual([
      { session: session.signal, reason: "transport-lost" },
    ]);
  });

  it("closes admission and stops the live helper on close", async () => {
    const w = await world({
      scenario: {
        server: {
          pages: { "active:": { result: { data: [], nextCursor: "c1" } } },
        },
      },
    });
    const scope = await w.scope();
    const session = new AbortController();
    expect((await w.page(scope, session.signal)).ok).toBe(true);
    expect(await w.client.close()).toEqual({ exitObserved: true });
    expect((w.children[1] as ChildProcess).exitCode).toBe(0);
    expect(w.lost).toEqual([]);
    expect(
      await w.client.prepareSource(
        {
          projectId: scope.projectId,
          directoryIdentity: scope.directoryIdentity,
        },
        new AbortController().signal,
      ),
    ).toMatchObject({ ok: false, error: { reason: "service-unavailable" } });
    expect(await w.page(scope, new AbortController().signal)).toMatchObject({
      ok: false,
      error: { reason: "service-unavailable" },
    });
  });
});

describe("through the real bridge", () => {
  async function bridged(w: Awaited<ReturnType<typeof world>>) {
    const projectId = "ab000000-0000-4000-8000-0000000000aa";
    const url = "file:///synthetic-workbench/index.html";
    const call = async (_method: string, request: { projectId: string }) =>
      request.projectId === projectId
        ? {
            ok: true,
            value: {
              project: {
                id: projectId,
                rootPath: w.project,
                name: "合成项目",
                coordinatorMemberId: "ab000000-0000-4000-8000-0000000000bb",
                createdAt: "2026-12-03T00:00:00.000Z",
              },
              members: [],
            },
          }
        : { ok: false, error: { code: "NOT_FOUND", message: "x" } };
    const notices: Array<{ state: { status: string; reason: string | null } }> =
      [];
    const bridge = new WorkbenchBridge(
      { call } as unknown as ConstructorParameters<typeof WorkbenchBridge>[0],
      new DirectoryLeases(),
      url,
      { codexAdapter: createCodexSourceAdapter(w.client) },
    );
    w.client.setSessionLostListener((session, reason) =>
      bridge.invalidateCodexSession(session, reason),
    );
    const win = { mainFrame: { url } };
    const event = { sender: win, senderFrame: win.mainFrame };
    bridge.addWindow(win, async () => w.project, {
      isLive: () => true,
      confirmRead: async () => "cancelled",
      confirmCodexRead: async () => "approved",
      sendInvalidation: (notice) => notices.push(notice),
    });
    cleanups.push(async () => bridge.removeWindow(win));
    const opened = await bridge.invoke("openCatalog", event, {
      projectId,
      n: 1,
    });
    if (!opened.ok) throw new Error(JSON.stringify(opened.error));
    const target = { viewId: opened.value.viewId, source: "codex" as const };
    return { bridge, event, target, notices };
  }

  it("invalidates the exact read when its idle reader reports configWarning", async () => {
    const w = await world();
    await writeFile(
      join(w.codexHome, "fake-scenario.json"),
      JSON.stringify({
        server: {
          secret,
          pages: {
            "active:": {
              result: { data: [thread(idA, w.project)], nextCursor: "c1" },
            },
          },
          afterList: { at: 1, emit: "config-warning", delay: 50 },
        },
      }),
    );
    const { bridge, event, target, notices } = await bridged(w);
    const granted = await bridge.invoke("grantCatalogSource", event, target);
    expect(granted.ok && granted.value.granted).toBe(true);
    const first = await bridge.invoke("readCatalog", event, {
      ...target,
      mode: "refresh",
    });
    expect(first.ok && first.value.rows).toHaveLength(1);
    await exited(w.children[1]!);
    expect(notices.at(-1)!.state).toEqual(
      expect.objectContaining({
        status: "interrupted",
        reason: "source-error",
      }),
    );
    expect(JSON.stringify(notices)).not.toContain(secret);
    const next = await bridge.invoke("readCatalog", event, {
      ...target,
      mode: "refresh",
    });
    expect(next.ok).toBe(false);
  });

  it("lets a normal final page stand without a failure notice", async () => {
    const w = await world();
    await writeFile(
      join(w.codexHome, "fake-scenario.json"),
      JSON.stringify({
        server: {
          pages: {
            "active:": {
              result: { data: [thread(idA, w.project)], nextCursor: null },
            },
          },
        },
      }),
    );
    const { bridge, event, target, notices } = await bridged(w);
    await bridge.invoke("grantCatalogSource", event, target);
    let page = await bridge.invoke("readCatalog", event, {
      ...target,
      mode: "refresh",
    });
    if (!page.ok) throw new Error(JSON.stringify(page.error));
    page = await bridge.invoke("readCatalog", event, {
      ...target,
      mode: "next",
      continuation: page.value.continuation!,
    });
    expect(page.ok && page.value).toMatchObject({
      continuation: null,
      state: { status: "partial" },
    });
    await exited(w.children[1]!);
    expect(notices).toEqual([]);
    expect(w.lost).toEqual([]);
  });
});

/**
 * A scripted child for timing races that a real process cannot stage
 * deterministically. Streams and the exit event are driven by the test.
 */
class StubChild extends EventEmitter {
  readonly pid = 490_123;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  readonly stdin: Writable;
  constructor(onFrame: (frame: Record<string, unknown>) => void = () => {}) {
    super();
    this.stdin = new Writable({
      write: (chunk, _encoding, callback) => {
        for (const line of chunk.toString("utf8").split("\n").filter(Boolean))
          onFrame(JSON.parse(line) as Record<string, unknown>);
        callback();
      },
    });
  }
  line(value: unknown) {
    this.stdout.write(`${JSON.stringify(value)}\n`);
  }
  /** A complete diagnostic: one line, both streams ended, then exit. */
  finish(text: string, code = 0) {
    this.stdout.end(text);
    this.stderr.end();
    this.emit("exit", code, null);
  }
  /** Exit when stdin is closed, like the real server on EOF. */
  exitOnEof() {
    this.stdin.once("finish", () =>
      queueMicrotask(() => this.emit("exit", 0, null)),
    );
    return this;
  }
  kill(signal: string) {
    this.signals.push(signal);
    return true;
  }
}

const readyStartup = `${JSON.stringify({ appServerVersion: version, configRequirements: { requirements: null } })}\n`;

function initializedReply(codexHome: string) {
  return {
    id: 0,
    result: {
      codexHome,
      platformFamily: "unix",
      platformOs: "macos",
      userAgent: `fake/${version}`,
    },
  };
}

/** A spawn that answers like the pinned binary, with hooks per process. */
function stubSpawn(hooks: {
  preflight?: (child: StubChild) => void;
  server?: (
    child: StubChild,
    frame: Record<string, unknown>,
    env: Record<string, string>,
  ) => void;
  launched?: string[];
}) {
  return (
    _file: string,
    args: readonly string[],
    options: { cwd: string; env: Record<string, string> },
  ) => {
    if (args.includes("--print-startup-config")) {
      hooks.launched?.push("preflight");
      const child = new StubChild().exitOnEof();
      queueMicrotask(() =>
        hooks.preflight ? hooks.preflight(child) : child.finish(readyStartup),
      );
      return child as unknown as CodexChild;
    }
    hooks.launched?.push("server");
    const child: StubChild = new StubChild((frame) => {
      if (hooks.server) return hooks.server(child, frame, options.env);
      if (frame.method === "initialize")
        child.line(initializedReply(options.env.CODEX_HOME!));
      if (frame.method === "thread/list")
        child.line({ id: frame.id, result: { data: [], nextCursor: "c1" } });
    }).exitOnEof();
    return child as unknown as CodexChild;
  };
}

describe("server pipe failures and the initialize boundary", () => {
  for (const pipe of ["stdin", "stdout", "stderr"] as const) {
    for (const stage of ["initialize", "thread/list", "idle"] as const) {
      it(`handles asynchronous ${pipe} failure during ${stage} exactly once`, async () => {
        const reached = Promise.withResolvers<StubChild>();
        const w = await world({
          timeouts: { initialize: 500, page: 500 },
          spawn: stubSpawn({
            server(child, frame, env) {
              // Leave the selected request outstanding. Emit the error from
              // outside write(), where a synchronous try/catch cannot help.
              if (frame.method === stage) return reached.resolve(child);
              if (frame.method === "initialize")
                child.line(initializedReply(env.CODEX_HOME!));
              if (frame.method === "thread/list") {
                child.line({
                  id: frame.id,
                  result: { data: [], nextCursor: "c1" },
                });
                reached.resolve(child);
              }
            },
          }),
        });
        const session = new AbortController().signal;
        const pending = w.page(await w.scope(), session);
        const child = await reached.promise;
        if (stage === "idle") expect((await pending).ok).toBe(true);
        const fail = () => child[pipe].emit("error", new Error(secret));
        expect(fail).not.toThrow();
        if (stage !== "idle") {
          const result = await pending;
          expect(result).toMatchObject({
            ok: false,
            error: { reason: "transport-lost" },
          });
          expect(JSON.stringify(result)).not.toContain(secret);
        }
        expect(fail).not.toThrow();
        expect(w.lost).toEqual(
          stage === "idle" ? [{ session, reason: "transport-lost" }] : [],
        );
        expect(await w.client.close()).toEqual({ exitObserved: true });
      });
    }
  }

  it("ignores late pipe errors after an expected stop", async () => {
    let server: StubChild | undefined;
    const spawn = stubSpawn({});
    const w = await world({
      spawn: (file, args, options) => {
        const child = spawn(file, args, options);
        if (!args.includes("--print-startup-config"))
          server = child as unknown as StubChild;
        return child;
      },
    });
    expect(
      (await w.page(await w.scope(), new AbortController().signal)).ok,
    ).toBe(true);
    expect(await w.client.close()).toEqual({ exitObserved: true });
    for (const pipe of ["stdout", "stdin", "stderr"] as const)
      expect(() =>
        server![pipe].emit("error", new Error(secret)),
      ).not.toThrow();
    expect(w.lost).toEqual([]);
  });

  for (const [trailing, reason] of [
    [
      JSON.stringify({ method: "configWarning", params: { summary: secret } }),
      "source-error",
    ],
    ["{", "invalid-response"],
  ] as const) {
    it(`preserves ${reason} after an initialize response in the same chunk`, async () => {
      const frames: unknown[] = [];
      const w = await world({
        spawn: stubSpawn({
          server(child, frame, env) {
            frames.push(frame.method);
            if (frame.method === "initialize") {
              const reply = initializedReply(env.CODEX_HOME!);
              child.stdout.write(`${JSON.stringify(reply)}\n${trailing}\n`);
              child.stdin.emit("error", new Error(secret));
            }
          },
        }),
      });
      const answer = await w.page(
        await w.scope(),
        new AbortController().signal,
      );
      expect(answer).toMatchObject({ ok: false, error: { reason } });
      expect(JSON.stringify(answer)).not.toContain(secret);
      expect(frames).toEqual(["initialize"]);
      expect(w.lost).toEqual([]);
    });
  }
});

/** Hold the first preflight past EOF until the test supplies its actual exit. */
async function heldPreflight(timeouts?: Partial<CodexTimeouts>) {
  const running = Promise.withResolvers<StubChild>();
  const launched: string[] = [];
  const w = await world({
    timeouts,
    spawn: stubSpawn({
      launched,
      preflight(child) {
        if (launched.length > 1) return child.finish(readyStartup);
        child.stdin.removeAllListeners("finish");
        running.resolve(child);
      },
    }),
  });
  const scope = await w.scope();
  const first = new AbortController();
  const original = w.page(scope, first.signal);
  const child = await running.promise;
  return { w, scope, original, first, child, launched };
}

describe("cancelled launch handoff and private directories", () => {
  it("rejects a failed preflight input pipe even if valid output follows", async () => {
    const w = await world({
      spawn: stubSpawn({
        preflight(child) {
          child.stdin.emit("error", new Error(secret));
          child.finish(readyStartup);
        },
      }),
    });
    expect(
      await w.page(await w.scope(), new AbortController().signal),
    ).toMatchObject({
      ok: false,
      error: { reason: "scope-unverified" },
    });
    expect(w.spawns).toHaveLength(1);
  });

  for (const action of [
    "continue",
    "abort",
    "close",
    "profile-change",
  ] as const) {
    it(`reserves a single successor during preflight shutdown: ${action}`, async () => {
      const { w, scope, original, first, child, launched } =
        await heldPreflight();
      first.abort();
      const next = new AbortController();
      let settled = false;
      const waiting = w.page(scope, next.signal).finally(() => {
        settled = true;
      });
      expect(await w.page(scope, new AbortController().signal)).toMatchObject({
        ok: false,
        error: { reason: "service-unavailable" },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(launched).toEqual(["preflight"]);
      expect.soft(settled).toBe(false);
      if (action === "abort") next.abort();
      const closing = action === "close" ? w.client.close() : undefined;
      if (action === "profile-change") {
        await rename(w.codexHome, join(w.home, "previous"));
        await mkdir(w.codexHome);
        await writeFile(join(w.codexHome, "state_5.sqlite"), "");
      }
      child.emit("exit", 0, null);
      expect(await original).toMatchObject({
        ok: false,
        error: { reason: "service-unavailable" },
      });
      if (closing) expect(await closing).toEqual({ exitObserved: true });
      const answer = await waiting;
      if (action === "continue") {
        expect(answer.ok).toBe(true);
        expect(launched).toEqual(["preflight", "preflight", "server"]);
        // The successful preflight's directories belong to its live server.
        const { cwd, env } = w.spawns[2]!.options;
        expect((await lstat(cwd)).isDirectory()).toBe(true);
        expect((await lstat(env.TMPDIR!)).isDirectory()).toBe(true);
      } else {
        const reason =
          action === "profile-change"
            ? "scope-unverified"
            : "service-unavailable";
        expect(answer).toMatchObject({ ok: false, error: { reason } });
        expect(launched).toEqual(["preflight"]);
      }
      expect(w.lost).toEqual([]);
    });
  }

  it("keeps an unconfirmed preflight and removes only its empty directory on late exit", async () => {
    const { w, scope, original, first, child, launched } = await heldPreflight({
      eof: 30,
      term: 30,
      kill: 30,
    });
    const { cwd, env } = w.spawns[0]!.options;
    const retained = join(env.TMPDIR!, "synthetic-content");
    await writeFile(retained, "keep");
    first.abort();
    const next = w.page(scope, new AbortController().signal);
    expect((await original).ok).toBe(false);
    expect(await next).toMatchObject({
      ok: false,
      error: { reason: "service-unavailable" },
    });
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect((await lstat(cwd)).isDirectory()).toBe(true);
    expect(launched).toEqual(["preflight"]);
    child.emit("exit", null, "SIGKILL");
    await expect
      .poll(() =>
        lstat(cwd).then(
          () => true,
          (error) => error.code,
        ),
      )
      .toBe("ENOENT");
    expect(await readFile(retained, "utf8")).toBe("keep");
  });

  it("removes the private cwd if creating TMPDIR fails", async () => {
    const w = await world({ spawn: stubSpawn({}) });
    const scope = await w.scope();
    const cwd = await mkdtemp(join(w.work, "codex-cwd-"));
    // Supply a real empty first directory and fail only the second allocation.
    const allocate = vi
      .mocked(mkdtemp)
      .mockResolvedValueOnce(cwd)
      .mockRejectedValueOnce(new Error("synthetic allocation failure"));
    try {
      expect(await w.page(scope, new AbortController().signal)).toMatchObject({
        ok: false,
        error: { reason: "scope-unverified" },
      });
      expect(w.spawns).toEqual([]);
      await expect.poll(() => readdir(w.work)).toEqual([]);
    } finally {
      allocate.mockReset();
    }
  });
});

describe("cancellation and publication races (P2 R1)", () => {
  for (const changed of ["component", "profile", "index"] as const) {
    it(`rejects a replaced ${changed} during directory preparation before the first spawn`, async () => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const w = await world({
        spawn: stubSpawn({}),
        beforeLstat: async (path) => {
          if (path.endsWith("/work")) {
            entered.resolve();
            await resume.promise;
          }
        },
      });
      const scope = await w.scope();
      const pending = w.page(scope, new AbortController().signal);
      await entered.promise;
      // Keep the old inode alive, and preserve the executable size. A check
      // that only looks at the pathname or size cannot detect this change.
      const index = join(w.codexHome, "state_5.sqlite");
      if (changed === "profile") {
        await rename(w.codexHome, join(w.home, "previous"));
        await mkdir(w.codexHome);
        await writeFile(index, "");
      } else {
        const path = changed === "component" ? w.component.executable : index;
        await rename(path, join(w.root, "previous"));
        await writeFile(path, changed === "component" ? "fake" : "");
      }
      resume.resolve();
      expect(await pending).toMatchObject({
        ok: false,
        error: { reason: "scope-unverified" },
      });
      expect(w.spawns).toEqual([]);
      await expect.poll(() => readdir(w.work)).toEqual([]);
    });
  }

  for (const action of ["close", "abort"] as const) {
    for (const step of [
      "state-check",
      "directory-check",
      "preflight-recheck",
    ] as const) {
      it(`spawns nothing after ${action} during the ${step} (QA-01)`, async () => {
        const launched: string[] = [];
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let armed = false;
        let preparing = false;
        const w = await world({
          spawn: stubSpawn({ launched }),
          beforeLstat: async (path) => {
            // Pause the initial inspection, work root check, or the component
            // recheck after the two temporary directories have been created.
            if (path.endsWith("/work")) preparing = true;
            const hit =
              step === "state-check"
                ? path.endsWith("/state_5.sqlite")
                : step === "directory-check"
                  ? path.endsWith("/work")
                  : preparing && path.endsWith("/MacOS/codex");
            if (armed && hit) {
              armed = false;
              entered.resolve();
              await resume.promise;
            }
          },
        });
        const scope = await w.scope();
        const session = new AbortController();
        armed = true;
        const pending = w.page(scope, session.signal);
        await entered.promise;
        if (action === "close")
          expect(await w.client.close()).toEqual({ exitObserved: true });
        else session.abort();
        resume.resolve();
        expect(await pending).toMatchObject({
          ok: false,
          error: { reason: "service-unavailable" },
        });
        expect(launched).toEqual([]);
        expect(w.spawns).toEqual([]);
        await expect.poll(() => readdir(w.work)).toEqual([]);
      });
    }
  }

  it("spawns nothing when closed while waiting for the previous reader to exit (QA-01)", async () => {
    const launched: string[] = [];
    let first: StubChild | undefined;
    const w = await world({
      spawn: (file, args, options) => {
        const child = stubSpawn({ launched })(file, args, options);
        if (!args.includes("--print-startup-config") && !first) {
          first = child as unknown as StubChild;
          // This reader ignores EOF so the next session must wait on it.
          first.stdin.removeAllListeners("finish");
        }
        return child;
      },
      timeouts: { eof: 200, term: 2_000 },
    });
    const a = new AbortController();
    expect((await w.page(await w.scope(), a.signal)).ok).toBe(true);
    const other = join(w.root, "other-project");
    await mkdir(other);
    const scopeB = await w.scope(other);
    a.abort();
    const waiting = w.page(scopeB, new AbortController().signal);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const closing = w.client.close();
    first!.emit("exit", null, "SIGTERM");
    expect(await closing).toEqual({ exitObserved: true });
    expect((await waiting).ok).toBe(false);
    expect(launched).toEqual(["preflight", "server"]);
  });

  it("reclaims an aborted running preflight through its own exit barrier (QA-01)", async () => {
    const launched: string[] = [];
    let held: StubChild | undefined;
    const w = await world({
      spawn: stubSpawn({
        launched,
        preflight: (child) => {
          if (!held)
            held = child; // first preflight never answers; exits on EOF
          else child.finish(readyStartup);
        },
      }),
    });
    const scope = await w.scope();
    const session = new AbortController();
    const pending = w.page(scope, session.signal);
    await expect.poll(() => launched.length).toBe(1);
    session.abort();
    expect((await pending).ok).toBe(false);
    expect(held!.signals).toEqual([]);
    // The slot was released by the real exit, so a new session may launch.
    expect((await w.page(scope, new AbortController().signal)).ok).toBe(true);
    expect(launched).toEqual(["preflight", "preflight", "server"]);
  });

  for (const event of ["config-warning", "abort", "exit"] as const) {
    it(`returns no parsed rows after a ${event} during the final identity recheck (QA-02)`, async () => {
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let blocking = false;
      let server: StubChild | undefined;
      const w = await world({
        spawn: stubSpawn({
          server: (child, frame, env) => {
            server = child;
            if (frame.method === "initialize")
              child.line({
                id: frame.id,
                result: {
                  codexHome: env.CODEX_HOME,
                  platformFamily: "unix",
                  platformOs: "macos",
                  userAgent: `fake/${version}`,
                },
              });
            if (frame.method === "thread/list") {
              blocking = true;
              child.line({
                id: frame.id,
                result: { data: [thread(idA, w.project)], nextCursor: null },
              });
            }
          },
        }),
        beforeLstat: async (path) => {
          if (blocking && path === w.component.appRoot) {
            blocking = false;
            entered.resolve();
            await resume.promise;
          }
        },
      });
      const session = new AbortController();
      const pending = w.page(await w.scope(), session.signal);
      await entered.promise;
      if (event === "config-warning")
        server!.line({ method: "configWarning", params: { summary: secret } });
      if (event === "abort") session.abort();
      if (event === "exit") server!.emit("exit", 9, null);
      await new Promise((resolve) => setImmediate(resolve));
      if (event === "config-warning")
        expect(w.lost).toEqual([
          { session: session.signal, reason: "source-error" },
        ]);
      resume.resolve();
      const answer = await pending;
      expect(answer.ok).toBe(false);
      expect(JSON.stringify(answer)).not.toContain(secret);
      expect(JSON.stringify(answer)).not.toContain(idA);
    });
  }

  it("still returns a normal page when nothing happens during the recheck (QA-02)", async () => {
    const w = await world({ spawn: stubSpawn({}) });
    expect(
      (await w.page(await w.scope(), new AbortController().signal)).ok,
    ).toBe(true);
  });

  const trailing: Array<[string, (child: StubChild) => void]> = [
    [
      "a second line after exit",
      (child) => {
        child.stdout.write(readyStartup);
        child.emit("exit", 0, null);
        setTimeout(() => {
          child.stdout.end("{}\n");
          child.stderr.end();
        }, 20);
      },
    ],
    [
      "late stderr over budget after exit",
      (child) => {
        child.stdout.end(readyStartup);
        child.emit("exit", 0, null);
        setTimeout(() => child.stderr.end("e".repeat(1024 * 1024 + 1)), 20);
      },
    ],
    [
      "pipes that never end",
      (child) => {
        child.stdout.write(readyStartup);
        child.emit("exit", 0, null);
      },
    ],
  ];
  for (const [name, behave] of trailing) {
    it(`starts no server for ${name} (QA-03)`, async () => {
      const launched: string[] = [];
      const w = await world({
        spawn: stubSpawn({ launched, preflight: behave }),
        timeouts: { preflight: 300 },
      });
      const started = Date.now();
      const answer = await w.page(
        await w.scope(),
        new AbortController().signal,
      );
      expect(answer).toMatchObject({
        ok: false,
        error: { reason: "scope-unverified" },
      });
      expect(launched).toEqual(["preflight"]);
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  }

  it("waits for both streams to finish after exit before trusting the line (QA-03)", async () => {
    const launched: string[] = [];
    const w = await world({
      spawn: stubSpawn({
        launched,
        preflight: (child) => {
          child.emit("exit", 0, null);
          setTimeout(() => {
            child.stdout.end(readyStartup);
            child.stderr.end();
          }, 20);
        },
      }),
    });
    expect(
      (await w.page(await w.scope(), new AbortController().signal)).ok,
    ).toBe(true);
    expect(launched).toEqual(["preflight", "server"]);
  });
});
