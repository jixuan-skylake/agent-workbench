/**
 * Optional Codex wiring through the production bridge and Mac ports with an
 * isolated temporary directory. The coordinator reply, native answers and
 * vendor pages are synthetic; no helper is started and no profile is read.
 */
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  CodexBoundScope,
  CodexScopedPage,
} from "../../src/catalog/catalog.js";
import { WorkbenchBridge } from "../../src/main/bridge.js";
import {
  MacCatalogPorts,
  createCodexSourceAdapter,
  type CatalogSourceAdapter,
  type CatalogWindow,
  type CodexCatalogSourceAdapter,
} from "../../src/main/catalog-ports.js";
import { DirectoryLeases } from "../../src/main/directories.js";
import type {
  CatalogPage,
  CatalogTarget,
  CodexCatalogRow,
} from "../../src/shared/catalog.js";
import type { Result } from "../../src/shared/contracts.js";

const url = "file:///synthetic-workbench/index.html";
const projectId = randomUUID();
const thread = "019a0000-0000-7000-8000-000000000001";
const parentThread = "019a0000-0000-7000-8000-000000000002";
const value = <T>(result: Result<T>) => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};
const sender = () => ({ mainFrame: { url } });
const event = (win: ReturnType<typeof sender>) => ({
  sender: win,
  senderFrame: win.mainFrame,
});
const instance = { configRoot: "/synthetic-home", device: "1", inode: "2" };

let area: string;
let root: string;
let win: ReturnType<typeof sender>;
let bridge: WorkbenchBridge | undefined;
let claudeConfirm: ReturnType<typeof vi.fn<CatalogWindow["confirmRead"]>>;
let claudeList: ReturnType<typeof vi.fn<CatalogSourceAdapter["listPage"]>>;
let claudePrepare: ReturnType<
  typeof vi.fn<CatalogSourceAdapter["prepareSource"]>
>;
let codexPrepare: ReturnType<
  typeof vi.fn<CodexCatalogSourceAdapter["prepareSource"]>
>;
let codexVerify: ReturnType<
  typeof vi.fn<CodexCatalogSourceAdapter["verifyScope"]>
>;
let codexList: ReturnType<
  typeof vi.fn<CodexCatalogSourceAdapter["listCursorPage"]>
>;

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
            createdAt: "2026-12-03T00:00:00.000Z",
          },
          members: [],
        },
      }
    : { ok: false, error: { code: "NOT_FOUND", message: "项目不存在" } },
);

function codexPage(nextCursor: string | null): CodexScopedPage {
  return {
    rawCount: 1,
    excluded: 0,
    nextCursor,
    rows: [
      {
        uuid: thread,
        updatedAt: "2026-12-03T00:00:00.000Z",
        kind: "child",
        relation: "parent",
        parentUuid: parentThread,
      },
    ],
  };
}

function start(
  options: {
    codex?: boolean;
    confirmCodex?: CatalogWindow["confirmCodexRead"];
  } = {},
) {
  bridge = new WorkbenchBridge(
    { call } as unknown as ConstructorParameters<typeof WorkbenchBridge>[0],
    new DirectoryLeases(),
    url,
    {
      sourceAdapter: {
        prepareSource: (...args) => claudePrepare(...args),
        verifyScope: async () => null,
        listPage: (...args) => claudeList(...args),
      },
      ...(options.codex
        ? {
            codexAdapter: {
              prepareSource: (...args) => codexPrepare(...args),
              verifyScope: (...args) => codexVerify(...args),
              listCursorPage: (...args) => codexList(...args),
            },
          }
        : {}),
      pageSize: 1,
    },
  );
  bridge.addWindow(win, async () => root, {
    isLive: () => true,
    confirmRead: (...args) => claudeConfirm(...args),
    ...(options.confirmCodex ? { confirmCodexRead: options.confirmCodex } : {}),
    sendInvalidation: () => undefined,
  });
  return bridge;
}

async function open(b: WorkbenchBridge, n = 1) {
  const opened = value(
    await b.invoke("openCatalog", event(win), { projectId, n }),
  );
  return {
    sources: opened.sources,
    codex: { viewId: opened.viewId, source: "codex" } as CatalogTarget,
    claude: { viewId: opened.viewId, source: "claude-code" } as CatalogTarget,
  };
}

beforeEach(async () => {
  area = await realpath(await mkdtemp(join(tmpdir(), "aw-codex-wiring-")));
  root = join(area, "project");
  await mkdir(root);
  win = sender();
  claudeConfirm = vi.fn(async () => "approved" as const);
  claudePrepare = vi.fn(async () => ({
    ok: true,
    value: { available: true, sourceInstance: instance },
  }));
  claudeList = vi.fn(async () => ({
    ok: true,
    value: {
      rawCount: 1,
      excluded: 0,
      rows: [{ uuid: randomUUID(), updatedAt: null, archived: "unknown" }],
    },
  }));
  codexPrepare = vi.fn(async () => ({
    ok: true,
    value: {
      available: true,
      sourceInstance: instance,
      codexReader: { kind: "bundled-cli", version: "0.171.0-alpha.13" },
    },
  }));
  codexVerify = vi.fn(async () => null);
  codexList = vi.fn(async () => ({ ok: true, value: codexPage(null) }));
});

afterEach(async () => {
  bridge?.removeWindow(win);
  bridge = undefined;
  await rm(area, { recursive: true, force: true });
});

it("keeps Codex at its fixed unavailable state when no Codex adapter is wired", async () => {
  const b = start();
  const { sources, codex } = await open(b);
  // P3: main publishes the fixed initial state under its real cause, the
  // reader being deliberately off in this build (same revision, no change).
  expect(sources[0]).toEqual({
    source: "codex",
    status: "unavailable",
    reason: "disabled",
    revision: 0,
  });
  expect(
    value(await b.invoke("grantCatalogSource", event(win), codex)),
  ).toEqual({
    granted: false,
    state: sources[0],
  });
  expect(codexPrepare).not.toHaveBeenCalled();
  expect(claudePrepare).not.toHaveBeenCalled();
});

it("never shows the Claude consent for Codex and refuses without a Codex consent", async () => {
  const b = start({ codex: true });
  const { sources, codex } = await open(b);
  expect(sources[0]).toMatchObject({ status: "ungranted", reason: null });
  expect(
    value(await b.invoke("grantCatalogSource", event(win), codex)),
  ).toMatchObject({
    granted: false,
    state: { status: "ungranted" },
  });
  expect(codexPrepare).toHaveBeenCalledTimes(1);
  expect(codexPrepare.mock.calls[0]![0]).toMatchObject({ projectId });
  expect(claudePrepare).not.toHaveBeenCalled();
  expect(claudeConfirm).not.toHaveBeenCalled();
  expect(codexList).not.toHaveBeenCalled();
});

it("routes a consented Codex read to the Codex adapter only", async () => {
  const confirmCodex = vi.fn<NonNullable<CatalogWindow["confirmCodexRead"]>>(
    async () => "approved",
  );
  const b = start({ codex: true, confirmCodex });
  const { codex, claude } = await open(b);
  expect(
    value(await b.invoke("grantCatalogSource", event(win), codex)).granted,
  ).toBe(true);
  const scope = confirmCodex.mock.calls[0]![0] as CodexBoundScope;
  expect(scope).toMatchObject({
    source: "codex",
    allowedRead: "codex-bundled-helper-indexed-thread-list",
    directoryIdentity: { canonicalPath: root },
  });
  expect(claudeConfirm).not.toHaveBeenCalled();

  const page = value(
    await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }),
  ) as CatalogPage;
  expect(codexList).toHaveBeenCalledTimes(1);
  expect(codexList.mock.calls[0]![1]).toEqual({ lane: "active", cursor: null });
  expect(codexList.mock.calls[0]![2]).toBe(1);
  expect(codexVerify).toHaveBeenCalled();
  expect(claudeList).not.toHaveBeenCalled();
  const row = page.rows[0] as CodexCatalogRow;
  expect(row).toMatchObject({
    kind: "child",
    relation: "parent",
    archived: "no",
  });
  expect(JSON.stringify(page)).not.toContain(parentThread);
  expect(page.continuation).toEqual(expect.any(String));

  // The independent Claude grant is unaffected by the Codex grant.
  expect(
    value(await b.invoke("grantCatalogSource", event(win), claude)).granted,
  ).toBe(true);
  expect(codexPrepare).toHaveBeenCalledTimes(1);
});

it("lets a Codex capture lock or adapter failure end only the Codex grant", async () => {
  const b = start({ codex: true, confirmCodex: async () => "approved" });
  const { codex, claude } = await open(b);
  value(await b.invoke("grantCatalogSource", event(win), codex));
  value(await b.invoke("grantCatalogSource", event(win), claude));
  b.setCatalogCaptureLock("codex", true);
  const locked = await b.invoke("readCatalog", event(win), {
    ...codex,
    mode: "refresh",
  });
  expect(locked.ok).toBe(false);
  expect(codexList).not.toHaveBeenCalled();
  expect(
    value(
      await b.invoke("readCatalog", event(win), { ...claude, mode: "refresh" }),
    ).state.status,
  ).toBe("partial");
  b.setCatalogCaptureLock("codex", false);

  codexVerify.mockResolvedValueOnce("scope-unverified");
  value(await b.invoke("grantCatalogSource", event(win), codex));
  codexVerify.mockResolvedValue(null);
  codexList.mockRejectedValueOnce(new Error("/private/vendor/detail"));
  expect(
    value(await b.invoke("grantCatalogSource", event(win), codex)).granted,
  ).toBe(true);
  const failed = value(
    await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }),
  );
  expect(failed.state).toMatchObject({
    status: "interrupted",
    reason: "source-error",
  });
  expect(JSON.stringify(failed)).not.toContain("/private/vendor/detail");
  expect(
    value(
      await b.invoke("readCatalog", event(win), { ...claude, mode: "refresh" }),
    ).state.status,
  ).toBe("partial");
});

it("checks the host block again at the Codex port and never crosses scope kinds", async () => {
  let blocked: "capture-locked" | null = "capture-locked";
  const ports = new MacCatalogPorts(
    { call } as unknown as ConstructorParameters<typeof MacCatalogPorts>[0],
    Symbol("owner"),
    { confirmRead: claudeConfirm, sendInvalidation: () => undefined },
    () => true,
    () => blocked,
    {
      prepareSource: (...args) => claudePrepare(...args),
      verifyScope: async () => null,
      listPage: (...args) => claudeList(...args),
    },
    {
      prepareSource: (...args) => codexPrepare(...args),
      verifyScope: (...args) => codexVerify(...args),
      listCursorPage: (...args) => codexList(...args),
    },
  );
  const scope = Object.freeze({
    projectId,
    directoryIdentity: {
      selectedPath: root,
      canonicalPath: root,
      device: "1",
      inode: "2",
    },
    source: "codex",
    sourceInstance: instance,
    codexReader: { kind: "bundled-cli", version: "0.171.0-alpha.13" },
    allowedRead: "codex-bundled-helper-indexed-thread-list",
  } as const);
  const position = { lane: "active", cursor: null } as const;
  const signal = new AbortController().signal;
  expect(await ports.listCursorPage!(scope, position, 1, signal)).toMatchObject(
    {
      ok: false,
      error: { reason: "capture-locked" },
    },
  );
  blocked = null;
  // A Codex scope can never reach the Claude offset reader.
  expect((await ports.listPage(scope as never, 0, 1, signal)).ok).toBe(false);
  expect(claudeList).not.toHaveBeenCalled();
  expect(codexList).not.toHaveBeenCalled();
  expect((await ports.listCursorPage!(scope, position, 1, signal)).ok).toBe(
    true,
  );
  expect(codexList).toHaveBeenCalledTimes(1);
  expect(
    new MacCatalogPorts(
      { call } as unknown as ConstructorParameters<typeof MacCatalogPorts>[0],
      Symbol("owner"),
      { confirmRead: claudeConfirm, sendInvalidation: () => undefined },
      () => true,
      () => null,
    ).listCursorPage,
  ).toBe(undefined);
});

it("stops the adapter's idle read session through the real bridge on revoke and window removal (R1-1)", async () => {
  codexList.mockResolvedValue({ ok: true, value: codexPage("vendor-next") });
  const b = start({ codex: true, confirmCodex: async () => "approved" });
  const { codex } = await open(b);
  value(await b.invoke("grantCatalogSource", event(win), codex));
  const first = value(
    await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }),
  );
  expect(first.continuation).toEqual(expect.any(String));
  const revoked = codexList.mock.calls[0]![3];
  expect(revoked.aborted).toBe(false);
  value(await b.invoke("revokeCatalogSource", event(win), codex));
  expect(revoked.aborted).toBe(true);

  value(await b.invoke("grantCatalogSource", event(win), codex));
  value(
    await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }),
  );
  const removed = codexList.mock.calls[1]![3];
  expect(removed).not.toBe(revoked);
  expect(removed.aborted).toBe(false);
  b.removeWindow(win);
  expect(removed.aborted).toBe(true);
});

it("never returns rows from a final page whose abort callback set the capture lock (R2)", async () => {
  codexList.mockImplementation(async (_scope, position, _limit, signal) => {
    if (position.lane === "archived")
      signal.addEventListener("abort", () =>
        bridge!.setCatalogCaptureLock("codex", true),
      );
    return {
      ok: true,
      value: {
        ...codexPage(null),
        rows: position.lane === "archived" ? codexPage(null).rows : [],
        rawCount: position.lane === "archived" ? 1 : 0,
      },
    };
  });
  const b = start({ codex: true, confirmCodex: async () => "approved" });
  const { codex } = await open(b);
  value(await b.invoke("grantCatalogSource", event(win), codex));
  const first = value(
    await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }),
  );
  expect(first.continuation).toEqual(expect.any(String));
  const last = await b.invoke("readCatalog", event(win), {
    ...codex,
    mode: "next",
    continuation: first.continuation!,
  });
  expect(codexList).toHaveBeenCalledTimes(2);
  if (last.ok) {
    expect(last.value.rows).toEqual([]);
    expect(last.value.continuation).toBe(null);
  }
});

it("forwards an exact lost Codex session to the matching window only (P2)", async () => {
  codexList.mockResolvedValue({ ok: true, value: codexPage("vendor-next") });
  const b = start({ codex: true, confirmCodex: async () => "approved" });
  const { codex, claude } = await open(b);
  value(await b.invoke("grantCatalogSource", event(win), codex));
  value(await b.invoke("grantCatalogSource", event(win), claude));
  value(
    await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }),
  );
  const session = codexList.mock.calls[0]![3];
  b.invalidateCodexSession(new AbortController().signal, "source-error");
  expect(session.aborted).toBe(false);
  b.invalidateCodexSession(session, "source-error");
  expect(session.aborted).toBe(true);
  expect(
    (await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }))
      .ok,
  ).toBe(false);
  expect(
    value(
      await b.invoke("readCatalog", event(win), { ...claude, mode: "refresh" }),
    ).state.status,
  ).toBe("partial");
});

it("binds the Codex adapter to the trusted client methods only (P2)", async () => {
  const calls: string[] = [];
  const client = {
    prepareSource: async () => {
      calls.push("prepare");
      return {
        ok: true as const,
        value: { available: false as const, reason: "not-integrated" as const },
      };
    },
    verifyScope: async () => {
      calls.push("verify");
      return null;
    },
    listCursorPage: async () => {
      calls.push("list");
      return { ok: true as const, value: codexPage(null) };
    },
  };
  const adapter = createCodexSourceAdapter(client);
  const signal = new AbortController().signal;
  await adapter.prepareSource(
    {
      projectId,
      directoryIdentity: {
        selectedPath: root,
        canonicalPath: root,
        device: "1",
        inode: "2",
      },
    },
    signal,
  );
  await adapter.verifyScope({} as CodexBoundScope);
  await adapter.listCursorPage(
    {} as CodexBoundScope,
    { lane: "active", cursor: null },
    1,
    signal,
  );
  expect(calls).toEqual(["prepare", "verify", "list"]);
  expect(Object.keys(adapter).sort()).toEqual([
    "listCursorPage",
    "prepareSource",
    "verifyScope",
  ]);
});

it("lets the main-only test hook confirm a published Codex full id (P3 R1)", async () => {
  const b = start({
    codex: true,
    confirmCodex: async () => "approved",
  });
  const { codex } = await open(b);
  value(await b.invoke("grantCatalogSource", event(win), codex));
  const miss = { matched: false, count: 0 };
  const match = (uuid: string, source = "codex") =>
    b.matchCatalogRootForTest(win, codex.viewId, source, uuid);
  expect(match(thread)).toEqual(miss);
  value(
    await b.invoke("readCatalog", event(win), { ...codex, mode: "refresh" }),
  );
  expect(match(thread)).toEqual({ matched: true, count: 1 });
  // The reserved parent and other sources never match.
  expect(match(parentThread)).toEqual(miss);
  expect(match(thread, "claude-code")).toEqual(miss);
  // A capture lock seals the hook as it seals the source.
  b.setCatalogCaptureLock("codex", true);
  expect(match(thread)).toEqual(miss);
  b.setCatalogCaptureLock("codex", false);
  expect(match(thread)).toEqual(miss);
});
