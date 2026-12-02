/** Private utility integration with real disposable directory identities and
 * controllable exit events. No test grants access to the user's home profile.
 */
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rename, rm } from "node:fs/promises";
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
import type { BoundScope } from "../../src/catalog/catalog.js";

const areas: string[] = [];
afterEach(async () => {
  await Promise.all(
    areas.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
  vi.useRealTimers();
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
async function setup(environment: object = {}) {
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
      configRoot: identity.canonicalPath,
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
