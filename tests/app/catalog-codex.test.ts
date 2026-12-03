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
};

function fixture(
  pages: Array<
    Result<CodexScopedPage> | (() => Promise<Result<CodexScopedPage>>)
  >,
  overrides: Partial<CatalogPorts> = {},
  pageSize: 1 | 25 = 25,
) {
  const owner = Symbol("document");
  const cursorCalls: CursorCall[] = [];
  const offsetCalls: string[] = [];
  const confirmed: unknown[] = [];
  const prepared: string[] = [];
  const notices: CatalogInvalidation[] = [];
  const queue = [...pages];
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
      listPage: async (scope) => {
        offsetCalls.push(scope.source);
        return ok({
          rawCount: 1,
          excluded: 0,
          rows: [{ uuid: id(900), updatedAt: null, archived: "unknown" }],
        });
      },
      listCursorPage: async (scope, position, limit) => {
        cursorCalls.push({ scope, position, limit });
        const next = queue.shift();
        if (!next) return ok(cursorPage([], null));
        return typeof next === "function" ? next() : next;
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
