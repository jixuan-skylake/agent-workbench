/**
 * Tests the production bridge, catalog and directory checks with an isolated
 * directory. Only the coordinator response, native answer and vendor read are
 * synthetic. No profile or application history is opened by these tests.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WorkbenchBridge } from "../../src/main/bridge.js";
import { CoordinatorClient } from "../../src/main/coordinator-client.js";
import type { CatalogSourceAdapter } from "../../src/main/catalog-ports.js";
import { DirectoryLeases } from "../../src/main/directories.js";
import type {
  CatalogInvalidation,
  CatalogPage,
  CatalogTarget,
  SourceState,
} from "../../src/shared/catalog.js";
import type { Result } from "../../src/shared/contracts.js";

const url = "file:///synthetic-workbench/index.html";
const projectId = randomUUID();
const source = "claude-code";
const initial = {
  source,
  status: "ungranted",
  reason: null,
  revision: 0,
} as const;
const rootId = randomUUID();
const value = <T>(result: Result<T>) => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const denied = { ok: false, error: { code: "FORBIDDEN" } };
const document = () => ({ mainFrame: { url } });
const senderEvent = (sender: ReturnType<typeof document>) => ({
  sender,
  senderFrame: sender.mainFrame,
});

let area: string;
let root: string;
let win: ReturnType<typeof document>;
let bridge: WorkbenchBridge;
let notices: CatalogInvalidation[];
let confirm: ReturnType<typeof vi.fn<() => Promise<"approved" | "cancelled">>>;
let list: ReturnType<typeof vi.fn<CatalogSourceAdapter["listPage"]>>;
let verify: ReturnType<typeof vi.fn<CatalogSourceAdapter["verifyScope"]>>;
let alive: boolean;

beforeEach(async () => {
  area = await realpath(await mkdtemp(join(tmpdir(), "aw-catalog-bridge-")));
  root = join(area, "project");
  await mkdir(root);
  win = document();
  alive = true;
  notices = [];
  confirm = vi.fn(async () => "approved" as const);
  verify = vi.fn(async () => null);
  list = vi.fn(async (_scope, offset) => ({
    ok: true,
    value: {
      rawCount: offset ? 0 : 1,
      rows: offset
        ? []
        : [{ uuid: rootId, updatedAt: null, archived: "unknown" }],
      excluded: 0,
    },
  }));
  const call = vi.fn(async (_method: string, request: { projectId: string }) =>
    request.projectId === projectId
      ? {
          ok: true,
          value: {
            project: {
              id: projectId,
              rootPath: root,
              name: "合成项目",
              coordinatorMemberId: randomUUID(),
              createdAt: "2026-12-02T00:00:00.000Z",
            },
            members: [],
          },
        }
      : { ok: false, error: { code: "NOT_FOUND", message: "项目不存在" } },
  );
  bridge = new WorkbenchBridge(
    { call } as unknown as ConstructorParameters<typeof WorkbenchBridge>[0],
    new DirectoryLeases(),
    url,
    {
      sourceAdapter: {
        prepareSource: async () => ({
          ok: true,
          value: {
            available: true,
            sourceInstance: {
              configRoot: "/synthetic-profile",
              device: "1",
              inode: "2",
            },
          },
        }),
        verifyScope: (...args) => verify(...args),
        listPage: (...args) => list(...args),
      },
      pageSize: 1,
    },
  );
  bridge.addWindow(win, async () => root, {
    isLive: () => alive,
    confirmRead: () => confirm(),
    sendInvalidation: (notice) => notices.push(notice),
  });
});

afterEach(async () => {
  bridge.removeWindow(win);
  await rm(area, { recursive: true, force: true });
});

async function open(n = 1): Promise<CatalogTarget> {
  const result = value(
    await bridge.invoke("openCatalog", senderEvent(win), { projectId, n }),
  );
  return { viewId: result.viewId, source };
}
const grant = (target: CatalogTarget) =>
  bridge.invoke("grantCatalogSource", senderEvent(win), target);
const revoke = (target: CatalogTarget) =>
  bridge.invoke("revokeCatalogSource", senderEvent(win), target);
const read = (target: CatalogTarget) =>
  bridge.invoke("readCatalog", senderEvent(win), {
    ...target,
    mode: "refresh",
  });

it("matches only the live trusted frame and current owner while capture is allowed", async () => {
  const target = await open();
  expect(value(await grant(target)).granted).toBe(true);
  expect(value(await read(target)).state.status).toBe("partial");
  expect(typeof bridge.matchCatalogRootForTest).toBe("function");
  const match = (sender = win, viewId = target.viewId) =>
    bridge.matchCatalogRootForTest(sender, viewId, source, rootId);
  const miss = { matched: false, count: 0 };
  expect(match()).toEqual({ matched: true, count: 1 });
  expect(match(document())).toEqual(miss);
  expect(match(win, randomUUID())).toEqual(miss);
  alive = false;
  expect(match()).toEqual(miss);
  alive = true;
  win.mainFrame.url = "file:///different-document/index.html";
  expect(match()).toEqual(miss);
  win.mainFrame.url = url;
  const originalFrame = win.mainFrame;
  win.mainFrame = { url };
  expect(match()).toEqual(miss);
  win.mainFrame = originalFrame;
  bridge.setCatalogCaptureLock(source, true);
  expect(match()).toEqual(miss);
  bridge.setCatalogCaptureLock(source, false);
  expect(match()).toEqual(miss);
  expect(value(await grant(target)).granted).toBe(true);
  expect(value(await read(target)).state.status).toBe("partial");
  bridge.reloadWindow(win);
  expect(match()).toEqual(miss);
  const reopened = await open();
  expect(value(await grant(reopened)).granted).toBe(true);
  value(await read(reopened));
  expect(match(win, reopened.viewId)).toEqual({ matched: true, count: 1 });
  bridge.stopCatalog();
  expect(match(win, reopened.viewId)).toEqual(miss);
});

it("cancelNativeGrantAfterRevoke seals native confirmation before its answer", async () => {
  const target = await open();
  const prompt = Promise.withResolvers<"approved">();
  const shown = Promise.withResolvers<void>();
  confirm.mockImplementation(() => {
    shown.resolve();
    return prompt.promise;
  });
  const pending = grant(target);
  await shown.promise;
  const result = value(await revoke(target));
  expect(result.state.status).toBe("ungranted");
  prompt.resolve("approved");
  expect(await pending).toMatchObject(denied);
  expect(await read(target)).toMatchObject(denied);
  expect(list).not.toHaveBeenCalled();
});

it("a cancelled native window leaves the view ungranted and issues no source read", async () => {
  const target = await open();
  confirm.mockResolvedValueOnce("cancelled");
  expect(value(await grant(target))).toEqual({
    granted: false,
    state: initial,
  });
  expect(await read(target)).toMatchObject(denied);
  expect(list).not.toHaveBeenCalled();
});

it("reloadDuringVerify retires the old owner before a waiting read reaches the source", async () => {
  const target = await open();
  expect(value(await grant(target)).granted).toBe(true);
  const waiting = Promise.withResolvers<void>();
  const verification = Promise.withResolvers<null>();
  verify.mockImplementationOnce(() => {
    waiting.resolve();
    return verification.promise;
  });
  const pending = read(target);
  await waiting.promise;
  bridge.reloadWindow(win);
  verification.resolve(null);
  expect(await pending).toMatchObject(denied);
  expect(await read(target)).toMatchObject(denied);
  expect((await open()).viewId).not.toBe(target.viewId);
  expect(list).not.toHaveBeenCalled();
  expect(notices).toEqual([]);
});

it("rejects a wrong main frame, URL or reused registration lease before reading", async () => {
  const frame = senderEvent(win);
  expect(
    await bridge.invoke(
      "openCatalog",
      { ...frame, senderFrame: { url } },
      { projectId, n: 1 },
    ),
  ).toMatchObject(denied);
  win.mainFrame.url = "https://untrusted.invalid/";
  expect(
    await bridge.invoke("openCatalog", senderEvent(win), { projectId, n: 1 }),
  ).toMatchObject(denied);
  win.mainFrame.url = url;
  const target = await open();
  const lease = value(
    await bridge.invoke("chooseDirectory", senderEvent(win)),
  )!;
  expect(await grant({ viewId: lease.token, source })).toMatchObject(denied);
  expect(
    await bridge.invoke("grantCatalogSource", senderEvent(win), {
      ...target,
      directoryToken: lease.token,
    }),
  ).toMatchObject({ ok: false, error: { code: "VALIDATION_ERROR" } });
  const other = document();
  bridge.addWindow(other, async () => null);
  expect(
    await bridge.invoke("grantCatalogSource", senderEvent(other), target),
  ).toMatchObject(denied);
  expect(confirm).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});

it("rejects a forged page UUID and invalidates a replacement at the registered pathname", async () => {
  const target = await open();
  expect(value(await grant(target)).granted).toBe(true);
  const page = value(await read(target));
  expect(page.rows).toHaveLength(1);
  expect(
    await bridge.invoke("readCatalog", senderEvent(win), {
      ...target,
      mode: "next",
      continuation: randomUUID(),
    }),
  ).toMatchObject(denied);
  expect(list).toHaveBeenCalledTimes(1);
  await rename(root, join(area, "old-project"));
  await mkdir(root);
  const replaced = value(await read(target));
  expect(replaced).toMatchObject({
    rows: [],
    continuation: null,
    state: { status: "unavailable", reason: "scope-unverified" },
  });
  expect(notices).toContainEqual({ ...target, state: replaced.state });
  expect(list).toHaveBeenCalledTimes(1);
});

it.each(["missing", "changed canonical target"])(
  "open reports a fixed directory error when the registered folder is %s",
  async (condition) => {
    const oldRoot = join(area, "moved-project");
    await rename(root, oldRoot);
    if (condition === "changed canonical target") await symlink(oldRoot, root);
    expect(
      await bridge.invoke("openCatalog", senderEvent(win), { projectId, n: 1 }),
    ).toEqual({
      ok: false,
      error: {
        code: "DIRECTORY_UNAVAILABLE",
        message: "项目文件夹不可用，无法打开会话目录。",
      },
    });
    expect(notices).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  },
);

it("untrustedAfterNavigation drops an in-flight source reply and does not send to its successor", async () => {
  const target = await open();
  await grant(target);
  const waiting = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Awaited<ReturnType<typeof list>>>();
  list.mockImplementationOnce(() => {
    waiting.resolve();
    return reply.promise;
  });
  const pending = read(target);
  await waiting.promise;
  win.mainFrame = { url };
  bridge.setCatalogCaptureLock(source, true);
  reply.resolve({
    ok: true,
    value: {
      rawCount: 1,
      excluded: 0,
      rows: [{ uuid: rootId, updatedAt: null, archived: "unknown" }],
    },
  });
  expect(await pending).toMatchObject(denied);
  expect(await grant(target)).toMatchObject(denied);
  expect(notices).toEqual([]);
});

it("destroying the owner seals pending approval and prevents notifications", async () => {
  const target = await open();
  const waiting = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<"approved">();
  confirm.mockImplementationOnce(() => {
    waiting.resolve();
    return answer.promise;
  });
  const pending = grant(target);
  await waiting.promise;
  alive = false;
  bridge.removeWindow(win);
  answer.resolve("approved");
  expect(await pending).toMatchObject(denied);
  expect(await read(target)).toMatchObject(denied);
  expect(notices).toEqual([]);
  expect(list).not.toHaveBeenCalled();
});

async function observationHelpers() {
  const { reduceObservation, emptyObservation } =
    await import("../../src/renderer/components/SessionCatalog.js");
  function grantedObservation() {
    return reduceObservation(
      reduceObservation(emptyObservation(initial), { type: "grant-start" }),
      {
        type: "grant-result",
        intent: 1,
        granted: true,
        state: { source, status: "idle", reason: null, revision: 1 },
      },
    );
  }
  return { reduceObservation, grantedObservation, emptyObservation };
}

function appliedPage(target: CatalogTarget, state: SourceState): CatalogPage {
  return {
    viewId: target.viewId,
    state,
    rows: [
      {
        key: randomUUID(),
        displayLabel: "12345678 · 1",
        updatedAt: null,
        archived: "unknown",
      },
    ],
    continuation: randomUUID(),
    observedAt: "2026-12-02T00:00:00.000Z",
    coverage: {
      pageRawCount: 1,
      pageExcludedCount: 0,
      pageDuplicateCount: 0,
      totalScannedPages: 1,
      totalScannedRawRows: 1,
      totalVisible: 1,
    },
  };
}

it("captureLockClearsRows immediately and unlocking leaves authority absent", async () => {
  const { reduceObservation, grantedObservation } = await observationHelpers();
  const target = await open();
  await grant(target);
  const page = value(await read(target));
  const observation = reduceObservation(
    reduceObservation(grantedObservation(), {
      type: "read-start",
      mode: "refresh",
    }),
    { type: "page", intent: 2, page },
  );
  expect(observation.rows).toHaveLength(1);
  bridge.setCatalogCaptureLock(source, true);
  const notice = notices.at(-1)!;
  expect(notice).toMatchObject({
    ...target,
    state: { status: "ungranted", reason: "capture-locked" },
  });
  expect(
    reduceObservation(observation, { type: "invalidate", state: notice.state }),
  ).toMatchObject({
    authorized: false,
    rows: [],
    continuation: null,
    observedAt: null,
    coverage: null,
    state: notice.state,
  });
  expect(value(await grant(target)).granted).toBe(false);
  bridge.setCatalogCaptureLock(source, false);
  expect(await read(target)).toMatchObject(denied);
  expect(list).toHaveBeenCalledTimes(1);
});

it("outOfOrderRevokeNotification cannot resurrect a page or overwrite a newer grant", async () => {
  const { reduceObservation, grantedObservation } = await observationHelpers();
  const target = { source, viewId: randomUUID() } as const;
  const started = reduceObservation(grantedObservation(), {
    type: "read-start",
    mode: "refresh",
  });
  const page = appliedPage(target, {
    source,
    status: "partial",
    reason: "partial-coverage",
    revision: 3,
  });
  const displayed = reduceObservation(started, {
    type: "page",
    intent: 2,
    page,
  });
  expect(displayed.rows).toHaveLength(1);
  expect(
    reduceObservation(displayed, { type: "page", intent: 2, page }),
  ).toEqual(displayed);
  const revoking = reduceObservation(displayed, { type: "revoke-start" });
  expect(revoking).toMatchObject({
    authorized: false,
    rows: [],
    continuation: null,
    observedAt: null,
    coverage: null,
  });
  expect(
    reduceObservation(revoking, { type: "page", intent: 2, page }),
  ).toEqual(revoking);
  const revoked = { ...initial, revision: 5 };
  const locked = { ...initial, revision: 6, reason: "capture-locked" } as const;
  const newer = reduceObservation(revoking, {
    type: "invalidate",
    state: locked,
  });
  const late = reduceObservation(newer, {
    type: "revoke-result",
    intent: 3,
    state: revoked,
  });
  expect(late.state).toEqual(locked);
  const retry = reduceObservation(late, { type: "grant-start" });
  const regranted = reduceObservation(retry, {
    type: "grant-result",
    intent: 4,
    granted: true,
    state: { source, status: "idle", reason: null, revision: 7 },
  });
  expect(regranted.authorized).toBe(true);
  expect(
    reduceObservation(regranted, { type: "invalidate", state: revoked }),
  ).toEqual(regranted);
});

it("duplicate revoke notification preserves a new grant before its reply", async () => {
  const { reduceObservation, grantedObservation } = await observationHelpers();
  const target = await open();
  expect(value(await grant(target)).granted).toBe(true);
  const revoking = reduceObservation(grantedObservation(), {
    type: "revoke-start",
  });
  const revoked = reduceObservation(revoking, {
    type: "revoke-result",
    intent: revoking.intent,
    ...value(await revoke(target)),
  });
  const waiting = reduceObservation(revoked, { type: "grant-start" });
  const duplicate = reduceObservation(waiting, {
    type: "invalidate",
    state: notices.at(-1)!.state,
  });
  expect(duplicate).toBe(waiting);
  expect(duplicate.operation).toBe("grant");
  const regranted = reduceObservation(duplicate, {
    type: "grant-result",
    intent: waiting.intent,
    ...value(await grant(target)),
  });
  expect(regranted).toMatchObject({
    authorized: true,
    operation: null,
    state: { status: "idle", revision: 3 },
  });
  value(await revoke(target));
  expect(await read(target)).toMatchObject(denied);
  expect(list).not.toHaveBeenCalled();
});

it.each([2, 3])(
  "keeps invalidation R3 when an obsolete grant callback carries R%i",
  async (approval) => {
    const { reduceObservation, emptyObservation } = await observationHelpers();
    const revoked = emptyObservation({ ...initial, revision: 1 });
    const waiting = reduceObservation(revoked, { type: "grant-start" });
    const locked = reduceObservation(waiting, {
      type: "invalidate",
      state: { ...initial, reason: "capture-locked", revision: 3 },
    });
    expect(locked).toMatchObject({
      authorized: false,
      operation: null,
      rows: [],
      continuation: null,
      state: { reason: "capture-locked", revision: 3 },
    });
    const final = reduceObservation(locked, {
      type: "grant-result",
      intent: waiting.intent,
      granted: true,
      state: { source, status: "idle", reason: null, revision: approval },
    });
    // A previous or duplicate revision cannot reauthorize this source.
    expect(final).toMatchObject({
      authorized: false,
      pendingGrantIntent: null,
      state: locked.state,
    });
  },
);

it("a locked notice generated before a new grant allows its later, current approval", async () => {
  const { reduceObservation, emptyObservation } = await observationHelpers();
  const target = await open();
  bridge.setCatalogCaptureLock(source, true);
  const oldLock = notices.at(-1)!.state;
  expect(oldLock).toMatchObject({ revision: 1, reason: "capture-locked" });
  bridge.setCatalogCaptureLock(source, false);

  const shown = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<"approved">();
  confirm.mockImplementationOnce(() => {
    shown.resolve();
    return answer.promise;
  });
  const waiting = reduceObservation(emptyObservation(initial), {
    type: "grant-start",
  });
  const pending = grant(target);
  await shown.promise;
  const locked = reduceObservation(waiting, {
    type: "invalidate",
    state: oldLock,
  });
  expect(locked).toMatchObject({
    authorized: false,
    operation: null,
    rows: [],
    state: oldLock,
  });
  answer.resolve("approved");
  const approved = value(await pending);
  expect(approved).toMatchObject({
    granted: true,
    state: { status: "idle", revision: 2 },
  });
  const arrived = {
    type: "grant-result",
    intent: waiting.intent,
    ...approved,
  } as const;
  expect(reduceObservation(locked, arrived)).toMatchObject({
    authorized: true,
    operation: null,
    state: approved.state,
  });
  const revokedLocally = reduceObservation(locked, { type: "revoke-start" });
  expect(reduceObservation(revokedLocally, arrived)).toBe(revokedLocally);
  value(await revoke(target));
  expect(await read(target)).toMatchObject(denied);
});

it("a lock generated after confirmation starts makes the core refuse the original grant", async () => {
  const { reduceObservation, emptyObservation } = await observationHelpers();
  const target = await open();
  const shown = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<"approved">();
  confirm.mockImplementationOnce(() => {
    shown.resolve();
    return answer.promise;
  });
  const waiting = reduceObservation(emptyObservation(initial), {
    type: "grant-start",
  });
  const pending = grant(target);
  await shown.promise;
  bridge.setCatalogCaptureLock(source, true);
  const locked = reduceObservation(waiting, {
    type: "invalidate",
    state: notices.at(-1)!.state,
  });
  bridge.setCatalogCaptureLock(source, false);
  answer.resolve("approved");
  const rejected = await pending;
  expect(rejected).toMatchObject(denied);
  if (rejected.ok) throw new Error("An invalidated grant must fail.");
  expect(
    reduceObservation(locked, {
      type: "error",
      intent: waiting.intent,
      error: rejected.error,
    }),
  ).toMatchObject({
    authorized: false,
    operation: null,
    rows: [],
    error: "",
    state: { revision: 1, reason: "capture-locked" },
  });
  expect(await read(target)).toMatchObject(denied);
  expect(list).not.toHaveBeenCalled();
});

it("coordinator failure invalidates the active view and prevents directory reopening", async () => {
  const target = await open();
  await grant(target);
  value(await read(target));
  bridge.stopCatalog();
  expect(notices).toContainEqual(
    expect.objectContaining({
      ...target,
      state: expect.objectContaining({
        status: "interrupted",
        reason: "service-unavailable",
      }),
    }),
  );
  expect(await read(target)).toMatchObject({
    ok: false,
    error: { code: "SERVICE_UNAVAILABLE" },
  });
  expect(
    await bridge.invoke("openCatalog", senderEvent(win), { projectId, n: 2 }),
  ).toMatchObject({ ok: false, error: { code: "SERVICE_UNAVAILABLE" } });
});

it("coordinator terminal notification tolerates throwing observers and keeps pending command results", async () => {
  const transport = Object.assign(new EventEmitter(), {
    postMessage: vi.fn(() => true),
    kill: vi.fn(() => {
      transport.emit("exit");
      return true;
    }),
  });
  const client = new CoordinatorClient(transport);
  transport.emit("message", {
    id: "ready",
    result: {
      ok: true,
      value: {
        arch: "arm64",
        node: "test",
        electron: "test",
        modules: "test",
        napi: "test",
      },
    },
  });
  const order: string[] = [];
  client.onUnavailable(() => {
    throw new Error("synthetic observer failure");
  });
  client.onUnavailable(() => order.push("terminal"));
  const pending = client.call("listProjects");
  await Promise.resolve();
  expect(transport.postMessage).toHaveBeenCalledOnce();
  transport.emit("error");
  expect(await pending).toMatchObject({
    ok: false,
    error: { code: "SERVICE_UNAVAILABLE", reason: "outcome-unknown" },
  });
  expect(transport.kill).toHaveBeenCalledOnce();
  expect(() =>
    client.onUnavailable(() => {
      throw new Error("synthetic immediate failure");
    }),
  ).not.toThrow();
  client.onUnavailable(() => order.push("late"));
  expect(order).toEqual(["terminal", "late"]);
});
