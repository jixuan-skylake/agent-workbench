/**
 * Codex in the portable catalog core: grant scope, two-lane cursor paging,
 * shared budget, parent-key reservation and isolation from the Claude grant.
 * Every vendor response is a synthetic port result. No process or profile.
 */
import { describe, expect, it } from "vitest";
import {
  Catalog,
  type CatalogPorts,
  type CodexBoundScope,
  type CodexScopedPage,
  type CodexScopedRow,
} from "../../src/catalog/catalog.js";
import type { CodexPosition } from "../../src/catalog/codex-protocol.js";
import {
  validateCatalogRow,
  type CatalogInvalidation,
  type CatalogPage,
  type CatalogTarget,
  type CodexCatalogRow,
} from "../../src/shared/catalog.js";
import type { Result } from "../../src/shared/contracts.js";

const projectA = "ab000000-0000-4000-8000-000000000001";
const directoryIdentity = {
  selectedPath: "/synthetic/project",
  canonicalPath: "/synthetic/project",
  device: "5",
  inode: "19",
};
const sourceInstance = {
  configRoot: "/synthetic/codex-home",
  device: "6",
  inode: "25",
};
const codexReader = {
  kind: "bundled-cli",
  version: "0.171.0-alpha.13",
} as const;
const time = "2026-12-03T01:00:00.000Z";
const ok = <T>(value: T): Result<T> => ({ ok: true, value });
const id = (n: number) =>
  `019a0000-0000-7000-8000-${String(n).padStart(12, "0")}`;
const key =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

function session(uuid: string): CodexScopedRow {
  return {
    uuid,
    updatedAt: time,
    kind: "session",
    relation: "none",
    parentUuid: null,
  };
}
function child(uuid: string, parent: string): CodexScopedRow {
  return {
    uuid,
    updatedAt: time,
    kind: "child",
    relation: "parent",
    parentUuid: parent,
  };
}
function fork(uuid: string, parent: string): CodexScopedRow {
  return {
    uuid,
    updatedAt: time,
    kind: "fork",
    relation: "forked-from",
    parentUuid: parent,
  };
}
function cursorPage(
  rows: CodexScopedRow[],
  nextCursor: string | null,
): CodexScopedPage {
  return { rawCount: rows.length, rows, excluded: 0, nextCursor };
}

type CursorCall = {
  scope: CodexBoundScope;
  position: CodexPosition;
  limit: number;
  signal: AbortSignal;
  index: number;
};
type ScriptedPage =
  | Result<CodexScopedPage>
  | ((call: CursorCall) => Promise<Result<CodexScopedPage>>);

function fixture(
  pages: ScriptedPage[] | ((call: CursorCall) => ScriptedPage),
  overrides: Partial<CatalogPorts> = {},
  pageSize: 1 | 25 = 25,
) {
  const owner = Symbol("document");
  const cursorCalls: CursorCall[] = [];
  const offsetCalls: string[] = [];
  const offsetSignals: AbortSignal[] = [];
  const confirmed: unknown[] = [];
  const prepared: string[] = [];
  const notices: CatalogInvalidation[] = [];
  const queue = typeof pages === "function" ? [] : [...pages];
  const catalog = new Catalog(
    {
      describeProject: async (projectId) =>
        ok({ projectId, directoryIdentity }),
      prepareSource: async (_project, source) => {
        prepared.push(source);
        return ok({ available: true, sourceInstance, codexReader });
      },
      confirmRead: async (scope) => {
        confirmed.push(scope);
        return "approved";
      },
      verifyScope: async () => null,
      listPage: async (scope, _offset, _limit, signal) => {
        offsetCalls.push(scope.source);
        offsetSignals.push(signal);
        return ok({
          rawCount: 1,
          excluded: 0,
          rows: [{ uuid: id(900), updatedAt: null, archived: "unknown" }],
        });
      },
      listCursorPage: async (scope, position, limit, signal) => {
        const call = {
          scope,
          position,
          limit,
          signal,
          index: cursorCalls.length + 1,
        };
        cursorCalls.push(call);
        const next = typeof pages === "function" ? pages(call) : queue.shift();
        if (!next) return ok(cursorPage([], null));
        return typeof next === "function" ? next(call) : next;
      },
      invalidate: (_owner, notice) => notices.push(notice),
      ...overrides,
    },
    { pageSize },
  );
  async function open(n = 0) {
    const opened = value(await catalog.open(owner, n, projectA));
    return {
      codex: { viewId: opened.viewId, source: "codex" } as CatalogTarget,
      claude: { viewId: opened.viewId, source: "claude-code" } as CatalogTarget,
      sources: opened.sources,
    };
  }
  async function grant(n = 0) {
    const targets = await open(n);
    expect(value(await catalog.grant(owner, targets.codex)).granted).toBe(true);
    return targets;
  }
  const refresh = (target: CatalogTarget) =>
    catalog.read(owner, { ...target, mode: "refresh" });
  const next = (target: CatalogTarget, page: CatalogPage) => {
    expect(page.continuation).toEqual(expect.any(String));
    return catalog.read(owner, {
      ...target,
      mode: "next",
      continuation: page.continuation!,
    });
  };
  return {
    owner,
    catalog,
    cursorCalls,
    offsetCalls,
    offsetSignals,
    confirmed,
    prepared,
    notices,
    open,
    grant,
    refresh,
    next,
  };
}

function codexRows(page: CatalogPage): CodexCatalogRow[] {
  return page.rows as CodexCatalogRow[];
}

describe("shared Codex row DTO", () => {
  const claudeRow = {
    key: "4a1b6e5c-0d2f-4c3b-8a9e-1f2d3c4b5a69",
    displayLabel: "019a0000 · 1",
    updatedAt: null,
    archived: "unknown",
  };
  const codexRow = {
    ...claudeRow,
    updatedAt: time,
    archived: "no",
    kind: "child",
    relation: "parent",
    parentKey: "5b2c7f6d-1e30-4d4c-9baf-202e3d4c5b6a",
  };

  it("keeps the Claude row exactly as before and rejects Codex fields on it", () => {
    expect(validateCatalogRow(claudeRow, "claude-code")).toEqual({
      ok: true,
      value: claudeRow,
    });
    expect(validateCatalogRow(codexRow, "claude-code").ok).toBe(false);
    expect(
      validateCatalogRow({ ...claudeRow, extra: 1 }, "claude-code").ok,
    ).toBe(false);
  });

  it("accepts only coherent Codex kind, relation and parent key combinations", () => {
    const accepted = [
      { kind: "session", relation: "none", parentKey: null },
      { kind: "fork", relation: "forked-from", parentKey: codexRow.parentKey },
      { kind: "child", relation: "parent", parentKey: codexRow.parentKey },
      { kind: "child", relation: "parent-unknown", parentKey: null },
      { kind: "unknown", relation: "parent-unknown", parentKey: null },
    ];
    for (const change of accepted)
      expect(
        validateCatalogRow({ ...codexRow, ...change }, "codex").ok,
        JSON.stringify(change),
      ).toBe(true);
    const rejected = [
      { kind: "session", relation: "none", parentKey: codexRow.parentKey },
      { kind: "session", relation: "parent", parentKey: codexRow.parentKey },
      { kind: "fork", relation: "forked-from", parentKey: null },
      { kind: "child", relation: "parent", parentKey: null },
      { kind: "unknown", relation: "parent", parentKey: codexRow.parentKey },
      { kind: "root", relation: "none", parentKey: null },
      { parentKey: codexRow.key },
      { parentKey: id(1).toUpperCase() + "x" },
      { archived: "unknown" },
      { updatedAt: null },
      { updatedAt: "2026-12-03" },
      { key: "not-a-key" },
      { displayLabel: id(1) },
      { displayLabel: "019a0000 · 1 · extra" },
    ];
    for (const change of rejected)
      expect(
        validateCatalogRow({ ...codexRow, ...change }, "codex").ok,
        JSON.stringify(change),
      ).toBe(false);
    expect(validateCatalogRow(claudeRow, "codex").ok).toBe(false);
    expect(validateCatalogRow(codexRow, "kimi-work").ok).toBe(false);
  });

  it("rejects a parent key that is the row key in another letter case (R1-5)", () => {
    for (const [rowKey, parentKey] of [
      [codexRow.key, codexRow.key.toUpperCase()],
      [codexRow.key.toUpperCase(), codexRow.key],
    ]) {
      expect(
        validateCatalogRow({ ...codexRow, key: rowKey, parentKey }, "codex").ok,
      ).toBe(false);
    }
    // A different key in upper case is still a syntactically valid parent.
    expect(
      validateCatalogRow(
        { ...codexRow, parentKey: codexRow.parentKey.toUpperCase() },
        "codex",
      ).ok,
    ).toBe(true);
  });
});

describe("Codex grant", () => {
  it("is ungranted only when a cursor port exists and binds a Codex-specific frozen scope", async () => {
    const f = fixture([]);
    const { codex, sources } = await f.open();
    expect(sources[0]).toEqual({
      source: "codex",
      status: "ungranted",
      reason: null,
      revision: 0,
    });
    const outcome = value(await f.catalog.grant(f.owner, codex));
    expect(outcome).toEqual({
      granted: true,
      state: { source: "codex", status: "idle", reason: null, revision: 1 },
    });
    expect(f.prepared).toEqual(["codex"]);
    const scope = f.confirmed[0] as CodexBoundScope;
    expect(scope).toEqual({
      projectId: projectA,
      directoryIdentity,
      source: "codex",
      sourceInstance,
      codexReader,
      allowedRead: "codex-bundled-helper-indexed-thread-list",
    });
    expect(Object.isFrozen(scope)).toBe(true);
    expect(Object.isFrozen(scope.codexReader)).toBe(true);
    expect(Object.isFrozen(scope.sourceInstance)).toBe(true);
  });

  it("refuses a preparation without a recognized Codex reader identity", async () => {
    for (const reader of [
      undefined,
      { kind: "desktop", version: "1" },
      { kind: "bundled-cli", version: "" },
    ]) {
      const f = fixture([], {
        prepareSource: async () =>
          ok({
            available: true,
            sourceInstance,
            ...(reader ? { codexReader: reader } : {}),
          } as never),
      });
      const { codex } = await f.open();
      expect(value(await f.catalog.grant(f.owner, codex))).toEqual({
        granted: false,
        state: {
          source: "codex",
          status: "unavailable",
          reason: "endpoint-unavailable",
          revision: 1,
        },
      });
      expect(f.confirmed).toEqual([]);
    }
  });
});

describe("Codex paging", () => {
  it("follows the vendor cursor through short and empty pages, then the archived lane", async () => {
    const f = fixture([
      ok(cursorPage([session(id(1))], "a1")),
      ok(cursorPage([], "a2")),
      ok(cursorPage([session(id(2))], null)),
      ok(cursorPage([session(id(3))], "b1")),
      ok(cursorPage([], null)),
    ]);
    const { codex } = await f.grant();
    let page = value(await f.refresh(codex));
    expect(codexRows(page).map((row) => row.archived)).toEqual(["no"]);
    page = value(await f.next(codex, page));
    expect(page.rows).toEqual([]);
    page = value(await f.next(codex, page));
    page = value(await f.next(codex, page));
    expect(codexRows(page).map((row) => row.archived)).toEqual(["yes"]);
    page = value(await f.next(codex, page));
    expect(page.continuation).toBe(null);
    expect(page.state).toMatchObject({
      status: "partial",
      reason: "partial-coverage",
    });
    expect(f.cursorCalls.map((call) => call.position)).toEqual([
      { lane: "active", cursor: null },
      { lane: "active", cursor: "a1" },
      { lane: "active", cursor: "a2" },
      { lane: "archived", cursor: null },
      { lane: "archived", cursor: "b1" },
    ]);
    expect(f.cursorCalls.every((call) => call.limit === 25)).toBe(true);
    expect(f.offsetCalls).toEqual([]);
    expect(page.coverage).toMatchObject({
      totalScannedPages: 5,
      totalScannedRawRows: 3,
      totalVisible: 3,
    });
  });

  it("rejects a repeated or cyclic vendor cursor without publishing the page", async () => {
    for (const pages of [
      [
        ok(cursorPage([session(id(1))], "a1")),
        ok(cursorPage([session(id(2))], "a1")),
      ],
      [
        ok(cursorPage([session(id(1))], "a1")),
        ok(cursorPage([session(id(2))], "a2")),
        ok(cursorPage([session(id(3))], "a1")),
      ],
    ]) {
      const f = fixture(pages);
      const { codex } = await f.grant();
      let page = value(await f.refresh(codex));
      for (let index = 1; index < pages.length - 1; index++)
        page = value(await f.next(codex, page));
      const last = value(await f.next(codex, page));
      expect(last).toMatchObject({
        rows: [],
        continuation: null,
        state: { status: "interrupted", reason: "invalid-response" },
      });
    }
  });

  it("shares one 80-page budget across both lanes", async () => {
    const pages = Array.from({ length: 90 }, (_, index) =>
      ok(cursorPage([], index === 39 ? null : `c${index}`)),
    );
    const f = fixture(pages);
    const { codex } = await f.grant();
    let page = value(await f.refresh(codex));
    let reads = 1;
    while (page.continuation) {
      page = value(await f.next(codex, page));
      reads++;
    }
    expect(reads).toBe(80);
    expect(page.state.reason).toBe("budget");
    expect(f.cursorCalls[40]!.position).toEqual({
      lane: "archived",
      cursor: null,
    });
  });

  it("counts reserved parent keys against the 2000-row budget", async () => {
    let n = 0;
    const pages = Array.from({ length: 80 }, (_, index) =>
      ok(
        cursorPage(
          Array.from({ length: 25 }, () => {
            n++;
            return child(id(n), id(100_000 + n));
          }),
          `c${index}`,
        ),
      ),
    );
    const f = fixture(pages);
    const { codex } = await f.grant();
    let page = value(await f.refresh(codex));
    let reads = 1;
    while (page.continuation) {
      page = value(await f.next(codex, page));
      reads++;
    }
    // 25 rows plus 25 new reservations per page reach 2000 after 40 pages.
    expect(reads).toBe(40);
    expect(page.state.reason).toBe("budget");
  });

  it("reserves a stable opaque key for a parent that arrives later", async () => {
    const f = fixture([
      ok(cursorPage([child(id(2), id(1)), fork(id(3), id(1))], "a1")),
      ok(cursorPage([session(id(1))], null)),
    ]);
    const { codex } = await f.grant();
    const first = value(await f.refresh(codex));
    const [childRow, forkRow] = codexRows(first);
    expect(childRow).toMatchObject({
      kind: "child",
      relation: "parent",
      archived: "no",
    });
    expect(forkRow).toMatchObject({ kind: "fork", relation: "forked-from" });
    expect(childRow!.parentKey).toMatch(key);
    expect(forkRow!.parentKey).toBe(childRow!.parentKey);
    const second = value(await f.next(codex, first));
    expect(codexRows(second)[0]).toMatchObject({
      key: childRow!.parentKey,
      kind: "session",
      relation: "none",
      parentKey: null,
    });
    for (const row of [...first.rows, ...second.rows]) {
      expect(validateCatalogRow(row, "codex").ok).toBe(true);
      expect(JSON.stringify(row)).not.toContain(id(1));
      expect(JSON.stringify(row)).not.toContain(id(2).slice(9));
    }
  });

  it("does not build a proven tree from a cycle", async () => {
    const f = fixture([
      ok(cursorPage([child(id(1), id(2))], "a1")),
      ok(cursorPage([child(id(3), id(1)), child(id(2), id(3))], null)),
    ]);
    const { codex } = await f.grant();
    const first = value(await f.refresh(codex));
    const second = value(await f.next(codex, first));
    const [three, two] = codexRows(second);
    expect(three).toMatchObject({
      parentKey: first.rows[0]!.key,
      relation: "parent",
    });
    expect(two).toMatchObject({
      key: codexRows(first)[0]!.parentKey,
      kind: "unknown",
      relation: "parent-unknown",
      parentKey: null,
    });
  });

  it("clears reservations and old cursors on refresh and revocation", async () => {
    const f = fixture([
      ok(cursorPage([child(id(2), id(1))], "a1")),
      ok(cursorPage([session(id(1))], null)),
      ok(cursorPage([child(id(2), id(1))], "a1")),
    ]);
    const { codex } = await f.grant();
    const stale = value(await f.refresh(codex));
    const reserved = codexRows(stale)[0]!.parentKey;
    const refreshed = value(await f.refresh(codex));
    expect(codexRows(refreshed)[0]).toMatchObject({ kind: "session" });
    expect(refreshed.rows[0]!.key).not.toBe(reserved);
    expect(f.cursorCalls.at(-1)!.position).toEqual({
      lane: "active",
      cursor: null,
    });
    const old = await f.next(codex, stale);
    expect(old.ok).toBe(false);

    const later = value(await f.refresh(codex));
    expect(value(await f.catalog.revoke(f.owner, codex)).state).toMatchObject({
      status: "ungranted",
      reason: null,
    });
    expect((await f.next(codex, later)).ok).toBe(false);
    expect((await f.refresh(codex)).ok).toBe(false);
  });

  it("reports a lane change while paging and rejects incoherent port pages", async () => {
    const f = fixture([
      ok(cursorPage([session(id(1))], null)),
      ok(cursorPage([session(id(1))], null)),
    ]);
    const { codex } = await f.grant();
    const first = value(await f.refresh(codex));
    expect(value(await f.next(codex, first))).toMatchObject({
      rows: [],
      state: { status: "partial", reason: "changed-while-paging" },
      coverage: { pageDuplicateCount: 1 },
    });

    const invalid: unknown[] = [
      { ...cursorPage([session(id(1))], null), extra: 1 },
      { ...cursorPage([session(id(1))], null), rawCount: 2 },
      cursorPage([{ ...session(id(1)), parentUuid: id(2) }], null),
      cursorPage([{ ...child(id(1), id(2)), parentUuid: null }], null),
      cursorPage([{ ...session(id(1)), kind: "root" } as never], null),
      cursorPage([{ ...session(id(1)), archived: "yes" } as never], null),
      cursorPage([{ ...session(id(1)), updatedAt: null } as never], null),
      cursorPage([session("not-a-uuid")], null),
      cursorPage([session(id(1))], ""),
      cursorPage(
        Array.from({ length: 26 }, (_, index) => session(id(index + 10))),
        null,
      ),
    ];
    for (const page of invalid) {
      const g = fixture([ok(page as CodexScopedPage)]);
      const { codex: target } = await g.grant();
      expect(
        value(await g.refresh(target)),
        JSON.stringify(page),
      ).toMatchObject({
        rows: [],
        state: { status: "interrupted", reason: "invalid-response" },
      });
    }
  });
});

describe("source isolation", () => {
  it("keeps a granted Claude source readable when Codex fails", async () => {
    const f = fixture([
      {
        ok: false,
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "x",
          reason: "transport-lost",
        },
      },
      () => Promise.reject(new Error("vendor detail /private/path")),
    ]);
    const { codex, claude } = await f.grant();
    expect(value(await f.catalog.grant(f.owner, claude)).granted).toBe(true);
    expect(value(await f.refresh(codex)).state).toMatchObject({
      status: "interrupted",
      reason: "transport-lost",
    });
    const claudePage = value(await f.refresh(claude));
    expect(claudePage.state).toMatchObject({ status: "partial" });
    expect(claudePage.rows[0]).not.toHaveProperty("kind");
    expect(f.offsetCalls).toEqual(["claude-code"]);

    expect(value(await f.catalog.grant(f.owner, codex)).granted).toBe(true);
    const failed = value(await f.refresh(codex));
    expect(failed.state).toMatchObject({
      status: "interrupted",
      reason: "source-error",
    });
    expect(JSON.stringify(failed)).not.toContain("/private/path");
    expect(value(await f.refresh(claude)).state.status).toBe("partial");
    expect(f.cursorCalls.every((call) => call.scope.source === "codex")).toBe(
      true,
    );
  });
});

/** Combined budget units as a consumer can observe them from published
 * pages: scanned raw rows plus parent keys that never became a row key. */
function budgetTracker() {
  const rowKeys = new Set<string>();
  const parentKeys = new Set<string>();
  return (page: CatalogPage) => {
    for (const row of codexRows(page)) {
      rowKeys.add(row.key);
      if (row.parentKey !== null) parentKeys.add(row.parentKey);
    }
    let reserved = 0;
    for (const parentKey of parentKeys) if (!rowKeys.has(parentKey)) reserved++;
    return page.coverage.totalScannedRawRows + reserved;
  };
}

/** Walk every continuation and assert the shared limit after each page. */
async function walk(f: ReturnType<typeof fixture>, target: CatalogTarget) {
  const use = budgetTracker();
  const pages: CatalogPage[] = [];
  const uses: number[] = [];
  let page = value(await f.refresh(target));
  for (;;) {
    pages.push(page);
    uses.push(use(page));
    expect(uses.at(-1)!, `page ${pages.length}`).toBeLessThanOrEqual(2000);
    if (page.continuation === null) break;
    page = value(await f.next(target, page));
  }
  return { pages, uses, last: pages.at(-1)! };
}

/** Source-review shape: 24 children first, then full pages, each child with a
 * distinct unloaded parent. Reaches 1998 units after 40 pages. */
function reviewFill(
  call: CursorCall,
  rows = call.index === 1 ? 24 : call.limit,
) {
  const start = call.index === 1 ? 0 : 24 + (call.index - 2) * 25;
  return ok(
    cursorPage(
      Array.from({ length: rows }, (_, offset) => {
        const n = start + offset + 1;
        return child(id(n), id(100_000 + n));
      }),
      `fill-${call.index}`,
    ),
  );
}

describe("Codex read session lifecycle (R1-1)", () => {
  const actions = [
    "revoke",
    "capture-lock",
    "navigate",
    "close",
    "drop-owner",
    "refresh",
  ] as const;

  for (const action of actions) {
    it(`ends the idle read session on ${action}`, async () => {
      const f = fixture([
        ok(cursorPage([session(id(1))], "a1")),
        ok(cursorPage([session(id(2))], "b1")),
      ]);
      const { codex } = await f.grant();
      const first = value(await f.refresh(codex));
      expect(first.continuation).toEqual(expect.any(String));
      const [call] = f.cursorCalls;
      expect(call!.signal.aborted).toBe(false);

      if (action === "revoke") value(await f.catalog.revoke(f.owner, codex));
      if (action === "capture-lock")
        f.catalog.invalidateSource(f.owner, "codex", "capture-locked");
      if (action === "navigate")
        value(await f.catalog.open(f.owner, 1, projectA));
      if (action === "close") value(await f.catalog.close(f.owner, 1));
      if (action === "drop-owner") f.catalog.dropOwner(f.owner);
      if (action === "refresh") {
        value(await f.refresh(codex));
        const second = f.cursorCalls[1]!;
        expect(second.signal).not.toBe(call!.signal);
        expect(second.signal.aborted).toBe(false);
        expect(second.position).toEqual({ lane: "active", cursor: null });
      }
      expect(call!.signal.aborted).toBe(true);
    });
  }

  it("shares one session signal across a snapshot and ends it with the walk", async () => {
    const f = fixture([
      ok(cursorPage([session(id(1))], "a1")),
      ok(cursorPage([session(id(2))], null)),
      ok(cursorPage([session(id(3))], null)),
    ]);
    const { codex } = await f.grant();
    let page = value(await f.refresh(codex));
    page = value(await f.next(codex, page));
    const [first, second] = f.cursorCalls;
    expect(second!.signal).toBe(first!.signal);
    expect(first!.signal.aborted).toBe(false);
    page = value(await f.next(codex, page));
    expect(page.continuation).toBe(null);
    expect(f.cursorCalls[2]!.signal).toBe(first!.signal);
    expect(first!.signal.aborted).toBe(true);
  });

  it("ends the session when a page fails", async () => {
    const f = fixture([
      {
        ok: false,
        error: { code: "SERVICE_UNAVAILABLE", message: "x", reason: "timeout" },
      },
    ]);
    const { codex } = await f.grant();
    expect(value(await f.refresh(codex)).state.reason).toBe("timeout");
    expect(f.cursorCalls[0]!.signal.aborted).toBe(true);
  });

  it("never carries an old vendor cursor into the next session", async () => {
    const f = fixture([
      ok(cursorPage([session(id(1))], "old-cursor")),
      ok(cursorPage([session(id(2))], "new-cursor")),
      ok(cursorPage([session(id(3))], null)),
    ]);
    const { codex } = await f.grant();
    const stale = value(await f.refresh(codex));
    const fresh = value(await f.refresh(codex));
    expect((await f.next(codex, stale)).ok).toBe(false);
    value(await f.next(codex, fresh));
    const [oldCall, newFirst, newNext] = f.cursorCalls;
    expect(f.cursorCalls).toHaveLength(3);
    expect(oldCall!.signal.aborted).toBe(true);
    expect(newFirst!.position).toEqual({ lane: "active", cursor: null });
    expect(newNext!.position).toEqual({ lane: "active", cursor: "new-cursor" });
    expect(newNext!.signal).toBe(newFirst!.signal);
    expect(f.cursorCalls.some((c) => c.position.cursor === "old-cursor")).toBe(
      false,
    );
  });

  it("leaves the Claude per-page signal untouched by Codex lifecycle events", async () => {
    const f = fixture([ok(cursorPage([session(id(1))], "a1"))], {}, 1);
    const { codex, claude } = await f.grant();
    expect(value(await f.catalog.grant(f.owner, claude)).granted).toBe(true);
    const claudeFirst = value(await f.refresh(claude));
    value(await f.refresh(codex));
    value(await f.catalog.revoke(f.owner, codex));
    expect(f.offsetSignals[0]!.aborted).toBe(false);
    value(await f.next(claude, claudeFirst));
    expect(f.offsetSignals[1]).not.toBe(f.offsetSignals[0]);
    expect(f.offsetSignals[1]!.aborted).toBe(false);
  });
});

describe("Codex combined budget bound (R1-2)", () => {
  it("bounds the request near the limit instead of publishing 2048 (review counterexample)", async () => {
    const f = fixture((call) => reviewFill(call));
    const { codex } = await f.grant();
    const { uses, last } = await walk(f, codex);
    expect(f.cursorCalls).toHaveLength(41);
    expect(uses[39]).toBe(1998);
    expect(f.cursorCalls[40]!.limit).toBe(1);
    expect(uses.at(-1)).toBe(2000);
    expect(last.state).toMatchObject({ status: "partial", reason: "budget" });
    expect(f.cursorCalls[0]!.signal.aborted).toBe(true);
  });

  it("does not publish 2001 after 1951 units (QA counterexample)", async () => {
    let n = 0;
    const f = fixture((call) => {
      if (call.index === 1) return ok(cursorPage([session(id(1))], "page-1"));
      return ok(
        cursorPage(
          Array.from({ length: call.limit }, () => {
            n++;
            return child(id(10 + n), id(500_000 + n));
          }),
          `page-${call.index}`,
        ),
      );
    });
    const { codex } = await f.grant();
    const { uses, last } = await walk(f, codex);
    expect(uses[39]).toBe(1951);
    expect(f.cursorCalls[40]!.limit).toBe(24);
    expect(uses.at(-1)).toBe(1999);
    // One unit left cannot hold a row plus its possible new parent.
    expect(f.cursorCalls).toHaveLength(41);
    expect(last).toMatchObject({
      continuation: null,
      state: { reason: "budget" },
    });
  });

  it("frees a reservation when the reserved parent arrives near the limit", async () => {
    const f = fixture((call) => {
      if (call.index <= 40) return reviewFill(call);
      if (call.index === 41)
        return ok(cursorPage([session(id(100_001))], "arrive"));
      return ok(cursorPage([child(id(90_000), id(800_000))], "after"));
    });
    const { codex } = await f.grant();
    const { pages, uses, last } = await walk(f, codex);
    expect(codexRows(pages[40]!)[0]!.key).toBe(
      codexRows(pages[0]!)[0]!.parentKey,
    );
    expect(uses[40]).toBe(1998);
    expect(f.cursorCalls[41]!.limit).toBe(1);
    expect(uses.at(-1)).toBe(2000);
    expect(f.cursorCalls).toHaveLength(42);
    expect(last.state.reason).toBe("budget");
  });

  it("counts excluded and duplicate rows and stops at one remaining unit", async () => {
    for (const final of [
      { rawCount: 1, excluded: 1, rows: [], nextCursor: "x" },
      cursorPage([child(id(1), id(100_001))], "dup"),
    ]) {
      const f = fixture((call) =>
        call.index <= 40 ? reviewFill(call) : ok(final),
      );
      const { codex } = await f.grant();
      const { uses, last } = await walk(f, codex);
      expect(uses.at(-1)).toBe(1999);
      expect(f.cursorCalls).toHaveLength(41);
      expect(last).toMatchObject({
        continuation: null,
        state: { reason: "budget" },
      });
    }
  });

  it("shares the bound across the lane switch and keeps short or empty cursor pages going", async () => {
    const f = fixture((call) => {
      if (call.index < 40) return reviewFill(call);
      if (call.index === 40) {
        const page = reviewFill(call);
        return ok({ ...value(page), nextCursor: null });
      }
      if (call.index === 41) return ok(cursorPage([], "archived-2"));
      return ok(cursorPage([session(id(70_000))], null));
    });
    const { codex } = await f.grant();
    const { uses, last } = await walk(f, codex);
    expect(f.cursorCalls[40]).toMatchObject({
      position: { lane: "archived", cursor: null },
      limit: 1,
    });
    expect(f.cursorCalls[41]).toMatchObject({
      position: { lane: "archived", cursor: "archived-2" },
      limit: 1,
    });
    expect(uses.at(-1)).toBe(1999);
    expect(last).toMatchObject({
      continuation: null,
      state: { reason: "partial-coverage" },
    });
  });

  it("rejects a page larger than the bounded request without publishing it", async () => {
    // Two sessions would still fit the budget (1998 + 2); only the bounded
    // request size can reject them. Two children with new parents (1998 + 4)
    // would also overflow; both must be refused before anything is committed.
    for (const oversized of [
      [session(id(60_001)), session(id(60_002))],
      [child(id(60_001), id(61_001)), child(id(60_002), id(61_002))],
    ]) {
      const f = fixture((call) =>
        call.index <= 40 ? reviewFill(call) : ok(cursorPage(oversized, "x")),
      );
      const { codex } = await f.grant();
      let page = value(await f.refresh(codex));
      while (f.cursorCalls.length < 41) page = value(await f.next(codex, page));
      expect(f.cursorCalls[40]!.limit).toBe(1);
      expect(page).toMatchObject({
        rows: [],
        continuation: null,
        state: { status: "interrupted", reason: "invalid-response" },
      });
      expect(f.cursorCalls[0]!.signal.aborted).toBe(true);
    }
  });
});

/**
 * R2: a trusted port may react to the session AbortSignal synchronously,
 * re-entering the catalog before abort() returns. Whatever the callback did,
 * the interrupted operation must not publish rows, a continuation or coverage,
 * must not start a new port read or verification, and must not overwrite the
 * newer cleared state.
 */
type Reentry =
  | "none"
  | "capture-lock"
  | "revoke"
  | "close"
  | "drop-owner"
  | "navigate"
  | "refresh";

function reenter(
  f: ReturnType<typeof fixture>,
  codex: CatalogTarget,
  action: Reentry,
  nested: Array<Promise<Result<CatalogPage>>>,
) {
  if (action === "capture-lock")
    f.catalog.invalidateSource(f.owner, "codex", "capture-locked");
  if (action === "revoke") void f.catalog.revoke(f.owner, codex);
  if (action === "close") void f.catalog.close(f.owner, 1);
  if (action === "drop-owner") f.catalog.dropOwner(f.owner);
  if (action === "navigate") void f.catalog.open(f.owner, 1, projectA);
  if (action === "refresh") nested.push(f.refresh(codex));
}

/** A sealed response carries no rows, continuation or page coverage. */
function expectSealed(result: Result<CatalogPage>, label: string) {
  if (!result.ok) return;
  expect(result.value.rows, label).toEqual([]);
  expect(result.value.continuation, label).toBe(null);
  expect(result.value.coverage.pageRawCount, label).toBe(0);
  expect(result.value.coverage.totalVisible, label).toBe(0);
}

describe("Codex synchronous abort re-entry (R2)", () => {
  const actions: Reentry[] = [
    "none",
    "capture-lock",
    "revoke",
    "close",
    "drop-owner",
    "navigate",
    "refresh",
  ];

  for (const terminal of ["end", "budget"] as const) {
    for (const action of actions) {
      it(`seals a ${terminal} page when its abort callback does ${action}`, async () => {
        let aborts = 0;
        const nested: Array<Promise<Result<CatalogPage>>> = [];
        const lastCall = terminal === "end" ? 2 : 41;
        const f = fixture((call) => {
          if (call.index === lastCall)
            call.signal.addEventListener("abort", () => {
              aborts++;
              reenter(f, codex, action, nested);
            });
          if (call.index > lastCall)
            return ok(cursorPage([session(id(77_000 + call.index))], "n1"));
          if (terminal === "budget") return reviewFill(call);
          return call.position.lane === "active"
            ? ok(cursorPage([session(id(1))], null))
            : ok(cursorPage([session(id(2))], null));
        });
        const { codex } = await f.grant();
        let page = value(await f.refresh(codex));
        while (f.cursorCalls.length < lastCall - 1)
          page = value(await f.next(codex, page));
        const result = await f.next(codex, page);
        expect(aborts).toBe(1);

        if (action === "none") {
          // Without re-entry the final page is still published normally.
          const final = value(result);
          expect(final.rows).toHaveLength(1);
          expect(final.continuation).toBe(null);
          expect(final.state).toMatchObject({
            status: "partial",
            reason: terminal === "end" ? "partial-coverage" : "budget",
          });
          return;
        }
        expectSealed(result, `${terminal}/${action}`);
        if (action === "capture-lock" || action === "revoke") {
          expect(f.notices.at(-1)!.state).toMatchObject({
            status: "ungranted",
            reason: action === "capture-lock" ? "capture-locked" : null,
          });
          expect((await f.refresh(codex)).ok).toBe(false);
        }
        if (action === "refresh") {
          // The nested refresh is a new, independent session that stays live.
          const fresh = value(await nested[0]!);
          expect(fresh.rows).toHaveLength(1);
          const newCall = f.cursorCalls[lastCall]!;
          expect(newCall.position).toEqual({ lane: "active", cursor: null });
          expect(newCall.signal.aborted).toBe(false);
        }
      });
    }
  }

  it("orders a callback's change after the revocation whose abort triggered it", async () => {
    const f = fixture((call) => {
      call.signal.addEventListener("abort", () =>
        f.catalog.invalidateSource(f.owner, "codex", "capture-locked"),
      );
      return ok(cursorPage([session(id(1))], "a1"));
    });
    const { codex } = await f.grant();
    value(await f.refresh(codex));
    const before = f.notices.length;
    const revoked = value(await f.catalog.revoke(f.owner, codex)).state;
    const notices = f.notices.slice(before).map(({ state }) => state);
    // The revocation is committed and announced first; the lock set by the
    // session's abort listener follows it and is the state that remains.
    expect(notices.map(({ reason }) => reason)).toEqual([
      null,
      "capture-locked",
    ]);
    expect(notices[1]!.revision).toBe(notices[0]!.revision + 1);
    expect(revoked).toEqual(notices[1]);
  });

  for (const phase of ["idle", "pending"] as const) {
    for (const action of ["capture-lock", "revoke", "close"] as const) {
      it(`does not reinstall a session when the ${phase} refresh abort callback does ${action}`, async () => {
        const held = Promise.withResolvers<Result<CodexScopedPage>>();
        const entered = Promise.withResolvers<void>();
        const verified: Array<string | undefined> = [];
        const nested: Array<Promise<Result<CatalogPage>>> = [];
        const f = fixture(
          (call) => {
            if (call.index === 1) {
              call.signal.addEventListener("abort", () =>
                reenter(f, codex, action, nested),
              );
              return ok(cursorPage([session(id(1))], "a1"));
            }
            if (call.index === 2)
              return () => {
                entered.resolve();
                return held.promise;
              };
            return ok(cursorPage([session(id(3))], null));
          },
          {
            verifyScope: async (scope) => {
              verified.push((scope as { source?: string } | undefined)?.source);
              return null;
            },
          },
        );
        const { codex } = await f.grant();
        const first = value(await f.refresh(codex));
        const stale = phase === "pending" ? f.next(codex, first) : undefined;
        // Wait until the old page is really in flight at the port.
        if (stale) await entered.promise;
        const noticesBefore = f.notices.length;
        const verifiedBefore = verified.length;

        const replaced = await f.refresh(codex);
        expect(replaced.ok).toBe(false);
        held.resolve(ok(cursorPage([session(id(2))], "a2")));
        if (stale) expect((await stale).ok).toBe(false);

        // No new session read or verification ran, never with an undefined scope.
        expect(f.cursorCalls).toHaveLength(phase === "pending" ? 2 : 1);
        expect(verified.slice(verifiedBefore)).toEqual([]);
        expect(verified.every((source) => source === "codex")).toBe(true);
        // The cleared state is the last word; nothing set it back to reading.
        const after = f.notices.slice(noticesBefore);
        if (action !== "close") {
          expect(after.map((notice) => notice.state.status)).toEqual([
            "ungranted",
          ]);
          expect((await f.refresh(codex)).ok).toBe(false);
        } else {
          expect(after).toEqual([]);
        }
      });
    }
  }
});

describe("exact Codex session invalidation (P2)", () => {
  it("clears only the grant whose current session the reader lost", async () => {
    const f = fixture([
      ok(cursorPage([session(id(1))], "a1")),
      ok(cursorPage([session(id(2))], "b1")),
    ]);
    const { codex, claude } = await f.grant();
    expect(value(await f.catalog.grant(f.owner, claude)).granted).toBe(true);
    const stale = value(await f.refresh(codex));
    const oldSession = f.cursorCalls[0]!.signal;
    value(await f.refresh(codex));
    const current = f.cursorCalls[1]!.signal;
    const before = f.notices.length;

    // An older session, an ended session or another document never clears it.
    expect(
      f.catalog.invalidateCodexSession(f.owner, oldSession, "source-error"),
    ).toBe(false);
    expect(
      f.catalog.invalidateCodexSession(
        Symbol("other"),
        current,
        "source-error",
      ),
    ).toBe(false);
    expect(
      f.catalog.invalidateCodexSession(
        f.owner,
        new AbortController().signal,
        "timeout",
      ),
    ).toBe(false);
    expect(f.notices.length).toBe(before);

    expect(
      f.catalog.invalidateCodexSession(f.owner, current, "source-error"),
    ).toBe(true);
    expect(f.notices.at(-1)).toMatchObject({
      source: "codex",
      state: { status: "interrupted", reason: "source-error" },
    });
    expect(current.aborted).toBe(true);
    expect((await f.next(codex, stale)).ok).toBe(false);
    expect((await f.refresh(codex)).ok).toBe(false);
    // The independent Claude grant stays readable.
    expect(value(await f.refresh(claude)).state.status).toBe("partial");
  });

  it("ignores a session that already ended normally", async () => {
    const f = fixture([ok(cursorPage([session(id(1))], null))]);
    const { codex } = await f.grant();
    let page = value(await f.refresh(codex));
    page = value(await f.next(codex, page));
    expect(page.continuation).toBe(null);
    const ended = f.cursorCalls[0]!.signal;
    expect(ended.aborted).toBe(true);
    expect(
      f.catalog.invalidateCodexSession(f.owner, ended, "transport-lost"),
    ).toBe(false);
    expect(page.state.status).toBe("partial");
  });
});

describe("trusted full-id match (P3 R1, G3 exact identity)", () => {
  it("confirms only a Codex thread published in the current snapshot", async () => {
    const parent = id(1);
    const first = id(2);
    const second = id(3);
    const f = fixture([
      ok(cursorPage([child(first, parent), session(second)], "c1")),
      ok(cursorPage([], null)),
    ]);
    const { codex } = await f.grant();
    const match = (uuid: string, owner = f.owner, source = "codex") =>
      f.catalog.matchPublishedRoot(owner, codex.viewId, source, uuid);
    const miss = { matched: false, count: 0 };
    const hit = { matched: true, count: 1 };
    expect(match(first)).toEqual(miss);
    const page = value(await f.refresh(codex));
    expect(match(first)).toEqual(hit);
    expect(match(second.toUpperCase())).toEqual(hit);
    // A parent only reserved for a later page is not a published thread.
    expect(match(parent)).toEqual(miss);
    expect(match(id(99))).toEqual(miss);
    expect(match(first.slice(0, 8))).toEqual(miss);
    expect(match(first, Symbol())).toEqual(miss);
    // The Codex snapshot never answers for another source.
    expect(match(first, f.owner, "claude-code")).toEqual(miss);
    // While the next page is pending there is no settled publication.
    const pending = f.next(codex, page);
    expect(match(first)).toEqual(miss);
    value(await pending);
    expect(match(first)).toEqual(hit);
    value(await f.catalog.revoke(f.owner, codex));
    expect(match(first)).toEqual(miss);
    expect(match(second)).toEqual(miss);
  });
});
