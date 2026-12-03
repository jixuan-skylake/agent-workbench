/** Private utility integration with real disposable directory identities and
 * controllable exit events. No test grants access to the user's home profile.
 */
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  ClaudeCatalogClient,
  closeCatalogUtilities,
} from "../../src/main/claude-catalog-client.js";
import { WorkbenchBridge } from "../../src/main/bridge.js";
import { createClaudeSourceAdapter } from "../../src/main/catalog-ports.js";
import {
  DirectoryLeases,
  inspectDirectory,
} from "../../src/main/directories.js";
import * as directoryMetadata from "../../src/main/directories.js";
import { Catalog, type BoundScope } from "../../src/catalog/catalog.js";

const areas: string[] = [];
afterEach(async () => {
  await Promise.all(
    areas.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
  vi.useRealTimers();
  vi.restoreAllMocks();
});
class Child extends EventEmitter {
  readonly posted: unknown[] = [];
  postMessage(frame: unknown) {
    this.posted.push(frame);
  }
  readonly kill = vi.fn(() => true);
  get id() {
    return (this.posted[0] as { id: string }).id;
  }
  candidate(data = {}) {
    this.emit("message", {
      id: this.id,
      ok: true,
      rawCount: 0,
      rows: [],
      excluded: 0,
      ...data,
    });
  }
}
async function setup(environment: object = {}, profileSuffix = "") {
  const home = await mkdtemp(join(tmpdir(), "aw-catalog-unit-"));
  areas.push(home);
  const profile = join(home, ".claude");
  await mkdir(profile);
  const directoryIdentity = (await inspectDirectory(home))!;
  const identity = (await inspectDirectory(profile))!;
  const scope: BoundScope = {
    projectId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    source: "claude-code",
    allowedRead: "default-profile-project-roots",
    directoryIdentity,
    sourceInstance: {
      configRoot: identity.canonicalPath + profileSuffix,
      device: identity.device,
      inode: identity.inode,
    },
  };
  const children: Child[] = [];
  const fork = vi.fn<(env: Record<string, string>) => Child>(() => {
    const child = new Child();
    children.push(child);
    return child;
  });
  const client = new ClaudeCatalogClient(fork, () => home, environment);
  const controller = new AbortController();
  const read = () => client.getClaudeRootPage(scope, 0, 25, controller.signal);
  async function nextChild() {
    const index = children.length;
    const page = read();
    await vi.waitFor(() => expect(children.length).toBe(index + 1));
    return { page, child: children[index] };
  }
  return {
    client,
    scope,
    controller,
    read,
    nextChild,
    children,
    fork,
    profile,
  };
}

it.each(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_PROJECT_DIR_NAME"])(
  "defaultProfileGate detects %s even when empty without reading ENV",
  async (key) => {
    const env = new Proxy(
      { [key]: "" },
      {
        get() {
          throw Error("no read");
        },
        ownKeys() {
          throw Error("no enumerate");
        },
      },
    );
    const f = await setup(env);
    expect(
      await f.client.prepareSource(f.scope, "claude-code", f.controller.signal),
    ).toMatchObject({
      ok: true,
      value: { available: false, reason: "scope-unverified" },
    });
    expect(await f.read()).toMatchObject({
      ok: false,
      error: { reason: "scope-unverified" },
    });
    expect(f.fork).not.toHaveBeenCalled();
  },
);
it("scopeIsBoundBeforeAndAfter natural exit and passes only two fixed env keys", async () => {
  const f = await setup();
  const { child, page } = await f.nextChild();
  expect(f.fork.mock.calls).toEqual([
    [{ LANG: "C", CLAUDE_CONFIG_DIR: f.scope.sourceInstance.configRoot }],
  ]);
  child.candidate();
  expect(child.posted[1]).toEqual({ id: child.id, finish: true });
  await rename(f.profile, f.profile + "-retained");
  await mkdir(f.profile);
  child.emit("exit", 0);
  expect(await page).toMatchObject({
    ok: false,
    error: { reason: "scope-unverified" },
  });
  expect(await f.read()).toMatchObject({
    ok: false,
    error: { reason: "scope-unverified" },
  });
  expect(f.fork).toHaveBeenCalledTimes(1);
});
it("withholds candidates until natural exit and discards nonzero exits", async () => {
  const f = await setup();
  const { child, page } = await f.nextChild();
  child.candidate();
  expect((await f.read()).ok).toBe(false);
  child.emit("exit", 1);
  expect(await page).toMatchObject({
    ok: false,
    error: { reason: "transport-lost" },
  });
  const second = await f.nextChild();
  second.child.candidate();
  second.child.emit("exit", 0);
  expect(await second.page).toEqual({
    ok: true,
    value: { rawCount: 0, rows: [], excluded: 0 },
  });
});
it("unconfirmedExitBlocksNewRead across revoked and regranted signals", async () => {
  const f = await setup();
  const { child, page } = await f.nextChild();
  child.candidate();
  f.controller.abort();
  expect(child.kill).toHaveBeenCalledTimes(1);
  expect((await page).ok).toBe(false);
  const newOwner = () =>
    f.client.getClaudeRootPage(f.scope, 0, 25, new AbortController().signal);
  expect((await newOwner()).ok).toBe(false);
  expect(f.fork).toHaveBeenCalledTimes(1);
  child.emit("exit", 0);
  const next = newOwner();
  await vi.waitFor(() => expect(f.children.length).toBe(2));
  f.children[1].candidate();
  f.children[1].emit("exit", 0);
  expect((await next).ok).toBe(true);
});
it.each([
  { rawCount: 26, excluded: 26 },
  { rawCount: 1 },
  { excluded: -1 },
  { rows: [{ uuid: "sensitive".repeat(9000) }] },
  { extra: "untrusted" },
  { id: "other" },
])("rejects malformed or oversized response before ACK", async (data) => {
  const f = await setup();
  const { child, page } = await f.nextChild();
  child.candidate(data);
  expect(child.posted.length).toBe(1);
  child.emit("exit", 0);
  expect(await page).toMatchObject({
    ok: false,
    error: { reason: "invalid-response" },
  });
});
it("closes both utility handles in parallel and requires both observed exits", async () => {
  const db = Promise.withResolvers<{ exitObserved: boolean }>();
  const catalog = Promise.withResolvers<{ exitObserved: boolean }>();
  const closeDB = vi.fn(() => db.promise),
    closeCatalog = vi.fn(() => catalog.promise);
  const result = closeCatalogUtilities(
    { close: closeDB },
    { close: closeCatalog },
  );
  expect(closeDB).toHaveBeenCalledOnce();
  expect(closeCatalog).toHaveBeenCalledOnce();
  catalog.resolve({ exitObserved: false });
  db.resolve({ exitObserved: true });
  expect(await result).toEqual({ exitObserved: false });
});

it.each([
  ["no response", 10_000],
  ["acknowledged candidate", 1_000],
] as const)(
  "%s exceeds its own deadline, killed exit=0 cannot publish",
  async (stage, ms) => {
    const f = await setup();
    vi.useFakeTimers();
    const { child, page } = await f.nextChild();
    if (stage === "acknowledged candidate") child.candidate();
    await vi.advanceTimersByTimeAsync(ms);
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("exit", 0);
    expect(await page).toMatchObject({
      ok: false,
      error: { reason: "timeout" },
    });
  },
);

it("quit permanently seals new reads and retries only the retained live handle", async () => {
  const f = await setup();
  vi.useFakeTimers();
  const { child, page } = await f.nextChild();
  const closing = f.client.close();
  expect(child.kill).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await closing).toEqual({ exitObserved: false });
  expect((await page).ok).toBe(false);
  expect((await f.read()).ok).toBe(false);
  const retry = f.client.close();
  expect(child.kill).toHaveBeenCalledTimes(2);
  child.emit("exit", 0);
  expect(await retry).toEqual({ exitObserved: true });
  expect((await f.read()).ok).toBe(false);
  expect(f.children).toHaveLength(1);
});

it("overlong bucket or invalid page bounds cannot fork", async () => {
  const f = await setup();
  const long = {
    ...f.scope,
    directoryIdentity: {
      ...f.scope.directoryIdentity,
      canonicalPath: "/" + "a".repeat(200),
    },
  };
  expect(
    await f.client.prepareSource(long, "claude-code", f.controller.signal),
  ).toMatchObject({ value: { available: false, reason: "scope-unverified" } });
  expect(
    (await f.client.getClaudeRootPage(long, 0, 25, f.controller.signal)).ok,
  ).toBe(false);
  for (const [offset, limit] of [
    [0, 0],
    [1, 25],
    [80, 1],
    [2000, 25],
    [-1, 1],
    [0, 26],
  ]) {
    expect(
      (
        await f.client.getClaudeRootPage(
          f.scope,
          offset,
          limit,
          f.controller.signal,
        )
      ).ok,
    ).toBe(false);
  }
  expect(f.fork).not.toHaveBeenCalled();
});

it("native consent, capture lock, revoke/regrant and dropOwner share the app exit barrier", async () => {
  const f = await setup();
  const root = f.scope.directoryIdentity.canonicalPath;
  const project = {
    id: f.scope.projectId,
    rootPath: root,
    name: "合成项目",
    coordinatorMemberId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const call = vi.fn(async () => ({
    ok: true,
    value: { project, members: [] },
  }));
  const url = "file:///app/index.html";
  const bridge = new WorkbenchBridge(
    { call } as unknown as ConstructorParameters<typeof WorkbenchBridge>[0],
    new DirectoryLeases(),
    url,
    { sourceAdapter: createClaudeSourceAdapter(f.client), pageSize: 1 },
  );
  let consent: "approved" | "scope-unverified" = "scope-unverified";
  const open = async () => {
    const sender = { mainFrame: { url } };
    bridge.addWindow(sender, async () => null, {
      isLive: () => true,
      confirmRead: async () => consent,
      sendInvalidation: () => {},
    });
    const event = { sender, senderFrame: sender.mainFrame };
    const view = await bridge.invoke("openCatalog", event, {
      projectId: project.id,
      n: 1,
    });
    if (!view.ok) throw Error("synthetic view unavailable");
    const target = { viewId: view.value.viewId, source: "claude-code" };
    return {
      sender,
      event,
      grant: () => bridge.invoke("grantCatalogSource", event, target),
      revoke: () => bridge.invoke("revokeCatalogSource", event, target),
      read: () =>
        bridge.invoke("readCatalog", event, { ...target, mode: "refresh" }),
    };
  };
  const first = await open();
  expect(await first.grant()).toMatchObject({
    value: { granted: false, state: { reason: "scope-unverified" } },
  });
  consent = "approved";
  bridge.setCatalogCaptureLock("claude-code", true);
  expect(await first.grant()).toMatchObject({
    value: { granted: false, state: { reason: "capture-locked" } },
  });
  expect(f.fork).not.toHaveBeenCalled();
  bridge.setCatalogCaptureLock("claude-code", false);
  expect(await first.grant()).toMatchObject({ value: { granted: true } });
  const pending = first.read();
  await vi.waitFor(() => expect(f.children.length).toBe(1));
  f.children[0].candidate();
  await first.revoke();
  expect(await first.grant()).toMatchObject({ value: { granted: true } });
  expect(await first.read()).toMatchObject({
    value: { state: { status: "interrupted" }, rows: [] },
  });
  bridge.removeWindow(first.sender);
  const second = await open();
  expect(await second.grant()).toMatchObject({ value: { granted: true } });
  expect(await second.read()).toMatchObject({
    value: { state: { status: "interrupted" }, rows: [] },
  });
  expect(f.fork).toHaveBeenCalledTimes(1);
  expect(
    await bridge.invoke("getProject", second.event, { projectId: project.id }),
  ).toMatchObject({ ok: true, value: { project } });
  f.children[0].emit("exit", 0);
  expect((await pending).ok).toBe(false);
  await second.grant();
  const fresh = second.read();
  await vi.waitFor(() => expect(f.children.length).toBe(2));
  f.children[1].candidate();
  f.children[1].emit("exit", 0);
  expect(await fresh).toMatchObject({
    ok: true,
    value: {
      state: { status: "partial", reason: "partial-coverage" },
      rows: [],
      coverage: { pageRawCount: 0 },
    },
  });
  bridge.removeWindow(second.sender);
});

/** Model only the directory metadata for two Unicode spellings. Keeping the
 * selected default path distinct also verifies that SDK normalization starts
 * at the resolved config root, as passed in the child's environment. */
async function profileSpellings() {
  const f = await setup({}, "-e\u0301");
  const metadata = (await inspectDirectory(f.profile))!;
  const original = {
    ...metadata,
    canonicalPath: f.scope.sourceInstance.configRoot,
  };
  const normalized = original.canonicalPath.normalize("NFC");
  let effective: typeof original | null = {
    ...original,
    canonicalPath: normalized,
  };
  vi.spyOn(directoryMetadata, "inspectDirectory").mockImplementation(
    async (path) => {
      if (path === f.profile) return original;
      if (path === normalized) return effective;
      throw Error("unexpected metadata lookup");
    },
  );
  return {
    ...f,
    setEffective: (value: typeof original | null) => {
      effective = value;
    },
    original,
    prepare: () =>
      f.client.prepareSource(f.scope, "claude-code", f.controller.signal),
  };
}

it.each(["absent", "different inode", "different device"])(
  "refuses an unproven SDK profile before confirmation and fork (%s)",
  async (scenario) => {
    const f = await profileSpellings();
    f.setEffective(
      scenario === "absent"
        ? null
        : {
            ...f.original,
            ...(scenario === "different inode"
              ? { inode: "-2" }
              : { device: "-2" }),
          },
    );
    expect(await f.prepare()).toMatchObject({
      value: { available: false, reason: "scope-unverified" },
    });
    expect(await f.read()).toMatchObject({
      error: { reason: "scope-unverified" },
    });
    expect(f.fork).not.toHaveBeenCalled();
  },
);

it("rechecks equivalent SDK metadata after consent and on completion", async () => {
  const f = await profileSpellings();
  expect(await f.prepare()).toMatchObject({
    value: { available: true, sourceInstance: f.scope.sourceInstance },
  });
  const { child, page } = await f.nextChild();
  expect(f.fork).toHaveBeenCalledWith({
    LANG: "C",
    CLAUDE_CONFIG_DIR: f.original.canonicalPath,
  });
  child.candidate();
  f.setEffective(null);
  child.emit("exit", 0);
  expect(await page).toMatchObject({ error: { reason: "scope-unverified" } });
  expect(await f.read()).toMatchObject({
    error: { reason: "scope-unverified" },
  });
  expect(f.fork).toHaveBeenCalledTimes(1);
});

it("accepts an actual disposable Unicode profile reached by the default symlink", async () => {
  const f = await setup();
  const target = f.profile + "-e\u0301";
  await rename(f.profile, target);
  await symlink(target, f.profile);
  // macOS normally resolves both spellings to this directory. On a
  // normalization-sensitive volume explicitly alias the private NFC name.
  if (!(await inspectDirectory(target.normalize("NFC"))))
    await symlink(target, target.normalize("NFC"));
  const identity = (await inspectDirectory(f.profile))!;
  const scope = {
    ...f.scope,
    sourceInstance: {
      configRoot: identity.canonicalPath,
      device: identity.device,
      inode: identity.inode,
    },
  };
  expect(
    await f.client.prepareSource(scope, "claude-code", f.controller.signal),
  ).toMatchObject({
    value: { available: true, sourceInstance: scope.sourceInstance },
  });
  expect(await f.client.verifyScope(scope)).toBeNull();
});

/** Drive the same grant and operation generations as the public refresh button.
 * The controllable child stays alive after kill until the test emits exit. */
async function replacingNext() {
  const f = await setup();
  const adapter = createClaudeSourceAdapter(f.client);
  const replacing = Promise.withResolvers<void>();
  const fourthRead = Promise.withResolvers<void>();
  let reads = 0;
  const catalog = new Catalog(
    {
      describeProject: async () => ({ ok: true, value: f.scope }),
      ...adapter,
      listPage: (...args) => {
        reads++;
        if (reads === 3) replacing.resolve();
        if (reads === 4) fourthRead.resolve();
        return adapter.listPage(...args);
      },
      confirmRead: async () => "approved",
      invalidate() {},
    },
    { pageSize: 1 },
  );
  const owner = Symbol();
  const opened = await catalog.open(owner, 1, f.scope.projectId);
  if (!opened.ok) throw Error("synthetic open failed");
  const target = { viewId: opened.value.viewId, source: "claude-code" };
  expect(await catalog.grant(owner, target)).toMatchObject({
    value: { granted: true },
  });
  const refresh = () => catalog.read(owner, { ...target, mode: "refresh" });
  const first = refresh();
  await vi.waitFor(() => expect(f.children).toHaveLength(1));
  f.children[0].candidate({ rawCount: 1, excluded: 1 });
  f.children[0].emit("exit", 0);
  const firstPage = await first;
  if (!firstPage.ok || !firstPage.value.continuation)
    throw Error("missing continuation");
  const next = catalog.read(owner, {
    ...target,
    mode: "next",
    continuation: firstPage.value.continuation,
  });
  await vi.waitFor(() => expect(f.children).toHaveLength(2));
  const old = f.children[1];
  old.candidate({ rawCount: 1, excluded: 1 });
  const latest = refresh();
  await replacing.promise;
  expect(old.kill).toHaveBeenCalledTimes(1);
  expect(f.children).toHaveLength(2);
  return {
    ...f,
    catalog,
    owner,
    target,
    refresh,
    next,
    old,
    latest,
    fourthRead,
  };
}

it("refresh waits for the superseded next page to exit and keeps its grant", async () => {
  const f = await replacingNext();
  f.old.emit("exit", 0);
  await vi.waitFor(() => expect(f.children).toHaveLength(3));
  expect(f.children[2].posted[0]).toMatchObject({ offset: 0, limit: 1 });
  f.children[2].candidate();
  f.children[2].emit("exit", 0);
  expect(await f.latest).toMatchObject({
    value: {
      state: { status: "partial" },
      rows: [],
      coverage: { pageRawCount: 0 },
    },
  });
  expect(await f.next).toMatchObject({
    ok: false,
    error: { code: "CONFLICT" },
  });
  const retry = f.refresh();
  await vi.waitFor(() => expect(f.children).toHaveLength(4));
  f.children[3].candidate();
  f.children[3].emit("exit", 0);
  expect(await retry).toMatchObject({
    value: { state: { status: "partial" } },
  });
});

it.each([
  "revoke",
  "leave",
  "owner",
  "lock",
  "quit",
  "scope replaced",
  "no exit",
])(
  "a refresh awaiting the cancelled page stays closed on %s",
  async (scenario) => {
    const f = await replacingNext();
    let quitting;
    switch (scenario) {
      case "revoke":
        await f.catalog.revoke(f.owner, f.target);
        break;
      case "leave":
        await f.catalog.close(f.owner, 2);
        break;
      case "owner":
        f.catalog.dropOwner(f.owner);
        break;
      case "lock":
        f.catalog.invalidateSource(f.owner, "claude-code", "capture-locked");
        break;
      case "quit":
        quitting = f.client.close();
        break;
      case "scope replaced":
        await rename(f.profile, f.profile + "-old");
        await mkdir(f.profile);
        break;
    }
    if (scenario !== "no exit") f.old.emit("exit", 0);
    const result = await f.latest;
    if (scenario === "scope replaced") {
      expect(result).toMatchObject({
        value: {
          state: { status: "unavailable", reason: "scope-unverified" },
          rows: [],
        },
      });
    } else if (scenario === "no exit" || scenario === "quit") {
      expect(result).toMatchObject({
        value: { state: { status: "interrupted" }, rows: [] },
      });
    } else {
      expect(result).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
    }
    if (scenario === "no exit") f.old.emit("exit", 0);
    if (quitting) expect(await quitting).toEqual({ exitObserved: true });
    expect((await f.next).ok).toBe(false);
    expect(f.fork).toHaveBeenCalledTimes(2);
    expect(f.old.kill).toHaveBeenCalledTimes(1);
  },
);

/** A stopped utility is global, but the admissible request belongs to its own
 * live grant. Only that request's signal and metadata authorize its new fork. */
it.each(["regrant", "new owner", "new grant revoked"])(
  "independently authorized %s can await an already cancelled child",
  async (scenario) => {
    const f = await replacingNext();
    await f.catalog.revoke(f.owner, f.target);
    let owner = f.owner;
    let target = f.target;
    if (scenario === "new owner") {
      f.catalog.dropOwner(owner);
      owner = Symbol();
      const opened = await f.catalog.open(owner, 1, f.scope.projectId);
      if (!opened.ok) throw Error("second document unavailable");
      target = { ...target, viewId: opened.value.viewId };
    }
    expect(await f.catalog.grant(owner, target)).toMatchObject({
      value: { granted: true },
    });
    const fresh = f.catalog.read(owner, { ...target, mode: "refresh" });
    await f.fourthRead.promise;
    expect(f.fork).toHaveBeenCalledTimes(2);
    if (scenario === "new grant revoked") await f.catalog.revoke(owner, target);
    f.old.emit("exit", 0);
    expect(await f.next).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(await f.latest).toMatchObject({ error: { code: "FORBIDDEN" } });
    if (scenario === "new grant revoked") {
      expect(await fresh).toMatchObject({ error: { code: "FORBIDDEN" } });
      expect(f.fork).toHaveBeenCalledTimes(2);
    } else {
      await vi.waitFor(() => expect(f.children).toHaveLength(3));
      expect(f.children[2].posted[0]).toMatchObject({ offset: 0 });
      f.children[2].candidate();
      f.children[2].emit("exit", 0);
      expect(await fresh).toMatchObject({
        value: { state: { status: "partial" }, rows: [] },
      });
    }
    expect(f.old.kill).toHaveBeenCalledTimes(1);
  },
);

it("a real IPC fault cannot be joined as a cancellation", async () => {
  const f = await setup();
  const { child, page } = await f.nextChild();
  child.emit("error");
  const another = await f.read();
  expect(another).toMatchObject({ error: { reason: "transport-lost" } });
  expect(f.fork).toHaveBeenCalledTimes(1);
  child.emit("exit", 0);
  expect(await page).toMatchObject({ error: { reason: "transport-lost" } });
});

it.each(["during confirmation", "after a published page"])(
  "SDK identity loss %s leaves zero fresh forks and no publishable roots",
  async (stage) => {
    const f = await profileSpellings();
    const catalog = new Catalog({
      describeProject: async () => ({ ok: true, value: f.scope }),
      ...createClaudeSourceAdapter(f.client),
      confirmRead: async () => {
        if (stage === "during confirmation") f.setEffective(null);
        return "approved";
      },
      invalidate() {},
    });
    const owner = Symbol();
    const opened = await catalog.open(owner, 1, f.scope.projectId);
    if (!opened.ok) throw Error("no synthetic view");
    const target = { viewId: opened.value.viewId, source: "claude-code" };
    const grant = await catalog.grant(owner, target);
    if (stage === "during confirmation") {
      expect(grant).toMatchObject({
        value: { granted: false, state: { reason: "scope-unverified" } },
      });
      expect(f.fork).not.toHaveBeenCalled();
    } else {
      expect(grant).toMatchObject({ value: { granted: true } });
      const refresh = () => catalog.read(owner, { ...target, mode: "refresh" });
      const first = refresh();
      await vi.waitFor(() => expect(f.children).toHaveLength(1));
      f.children[0].candidate({
        rawCount: 1,
        rows: [
          { uuid: f.scope.projectId, updatedAt: null, archived: "unknown" },
        ],
      });
      f.children[0].emit("exit", 0);
      const page = await first;
      if (!page.ok) throw Error("no synthetic page");
      expect(page.value.rows).toHaveLength(1);
      f.setEffective(null);
      expect(await refresh()).toMatchObject({
        value: {
          state: { reason: "scope-unverified" },
          rows: [],
          continuation: null,
        },
      });
      expect(await refresh()).toMatchObject({ error: { code: "FORBIDDEN" } });
      expect(f.fork).toHaveBeenCalledTimes(1);
    }
    expect(
      catalog.matchPublishedRoot(
        owner,
        target.viewId,
        target.source,
        f.scope.projectId,
      ),
    ).toEqual({ matched: false, count: 0 });
  },
);
