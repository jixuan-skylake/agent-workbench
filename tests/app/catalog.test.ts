/** Exercise the actual catalog while controlling when trusted dependencies can finish. */
import { expect, it } from "vitest";
import {
  Catalog,
  type CatalogPorts,
  type ProjectScope,
  type ScopedPage,
} from "../../src/catalog/catalog.js";
import {
  validateCatalogInvalidation,
  validateCloseCatalog,
  validateOpenCatalog,
  validateReadCatalog,
  validateCatalogTarget,
  type CatalogInvalidation,
  type CatalogPage,
  type CatalogTarget,
} from "../../src/shared/catalog.js";
import type { Result } from "../../src/shared/contracts.js";

const projectA = "ab000000-0000-4000-8000-000000000001";
const projectB = "ab000000-0000-4000-8000-000000000002";
const rootA = "12345678-abcd-4000-8000-000000000001";
const rootB = "12345678-abcd-4000-8000-000000000002";
const timestamp = "2026-12-02T09:00:00.000Z";
const directoryIdentity = {
  selectedPath: "/synthetic/project",
  canonicalPath: "/synthetic/project",
  device: "5",
  inode: "19",
};
const sourceInstance = {
  configRoot: "/synthetic/default-profile",
  device: "6",
  inode: "25",
};
const ok = <T>(value: T): Result<T> => ({ ok: true, value });

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
}

function page(...uuids: string[]): ScopedPage {
  return {
    rawCount: uuids.length,
    excluded: 0,
    rows: uuids.map((uuid) => ({
      uuid,
      archived: "unknown",
      updatedAt: timestamp,
    })),
  };
}

/** Signal entry and completion independently so races never depend on timers. */
function barrier<T>() {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<T>();
  return {
    entered: entered.promise,
    resolve: finish.resolve,
    enter() {
      entered.resolve();
      return finish.promise;
    },
  };
}

function fixture(overrides: Partial<CatalogPorts> = {}, pageSize: 1 | 25 = 1) {
  const owner = Symbol("first document");
  const calls: Array<{ offset: number; limit: number; signal: AbortSignal }> =
    [];
  const notices: CatalogInvalidation[] = [];
  const catalog = new Catalog(
    {
      describeProject: async (projectId) =>
        ok({ projectId, directoryIdentity }),
      prepareSource: async () => ok({ available: true, sourceInstance }),
      confirmRead: async () => "approved",
      verifyScope: async () => null,
      invalidate: (receivingOwner, notice) => {
        expect(receivingOwner).toBe(owner);
        notices.push(notice);
      },
      ...overrides,
      listPage(scope, offset, limit, signal) {
        calls.push({ offset, limit, signal });
        return (
          overrides.listPage?.(scope, offset, limit, signal) ??
          Promise.resolve(ok(page(rootA)))
        );
      },
    },
    { pageSize },
  );
  async function open(n = 0, projectId = projectA, document = owner) {
    const result = value(await catalog.open(document, n, projectId));
    const target: CatalogTarget = {
      viewId: result.viewId,
      source: "claude-code",
    };
    return { target, sources: result.sources };
  }
  async function grant(n = 0, document = owner) {
    const { target } = await open(n, projectA, document);
    expect(value(await catalog.grant(document, target)).granted).toBe(true);
    return target;
  }
  const refresh = (target: CatalogTarget, document = owner) =>
    catalog.read(document, { ...target, mode: "refresh" });
  const next = (
    target: CatalogTarget,
    continuation: string,
    document = owner,
  ) => catalog.read(document, { ...target, mode: "next", continuation });
  return { owner, catalog, calls, notices, open, grant, refresh, next };
}

function continuation(result: CatalogPage): string {
  expect(result.continuation).toEqual(expect.any(String));
  return result.continuation!;
}

const failure = (code: string, reason?: string) => ({
  ok: false,
  error: { code, ...(reason === undefined ? {} : { reason }) },
});

it("onlyOneExpectedUuid counts the requested root in a verified publication", async () => {
  const afterRead = barrier<null>();
  let holdPostVerification = false;
  const { catalog, owner, grant, refresh } = fixture(
    {
      listPage: async () => {
        holdPostVerification = true;
        return ok(page(rootA, rootB));
      },
      verifyScope: async () => {
        if (holdPostVerification) return afterRead.enter();
        return null;
      },
    },
    25,
  );
  const target = await grant();
  expect(typeof catalog.matchPublishedRoot).toBe("function");
  const match = (uuid: string, sender = owner, source = target.source) =>
    catalog.matchPublishedRoot(sender, target.viewId, source, uuid);
  const miss = { matched: false, count: 0 };
  expect(match(rootA)).toEqual(miss);
  const read = refresh(target);
  await afterRead.entered;
  expect(match(rootA)).toEqual(miss);
  afterRead.resolve(null);
  expect(value(await read).coverage.totalVisible).toBe(2);
  expect(match(rootA.toUpperCase())).toEqual({ matched: true, count: 1 });
  expect(match(rootB)).toEqual({ matched: true, count: 1 });
  expect(match("12345678-abcd-4000-8000-000000000003")).toEqual(miss);
  expect(match("12345678")).toEqual(miss);
  expect(match(rootA, Symbol())).toEqual(miss);
  expect(match(rootA, owner, "codex")).toEqual(miss);
  value(await catalog.close(owner, 1));
  expect(match(rootA)).toEqual(miss);
});

it("latePageCannotRestoreRevokedView even when the previous read returns a valid root", async () => {
  const nextPage = barrier<Result<ScopedPage>>();
  const { catalog, owner, grant, refresh, next } = fixture({
    listPage: async (_scope, offset) =>
      offset === 0 ? ok(page(rootA)) : nextPage.enter(),
  });
  const target = await grant();
  expect(typeof catalog.matchPublishedRoot).toBe("function");
  const match = (uuid: string) =>
    catalog.matchPublishedRoot(owner, target.viewId, target.source, uuid);
  const first = value(await refresh(target));
  expect(match(rootA)).toEqual({ matched: true, count: 1 });
  const later = next(target, continuation(first));
  await nextPage.entered;
  const miss = { matched: false, count: 0 };
  expect(match(rootA)).toEqual(miss);
  value(await catalog.revoke(owner, target));
  nextPage.resolve(ok(page(rootB)));
  expect(await later).toMatchObject(failure("FORBIDDEN"));
  expect(match(rootA)).toEqual(miss);
  expect(match(rootB)).toEqual(miss);
});

it("validates exact public parameter and invalidation shapes without invoking accessors", () => {
  const target = { viewId: projectA, source: "claude-code" };
  expect(
    validateOpenCatalog({ projectId: projectA.toUpperCase(), n: 0 }),
  ).toEqual(ok({ projectId: projectA, n: 0 }));
  expect(validateOpenCatalog({ projectId: projectA, n: -1 })).toMatchObject(
    failure("VALIDATION_ERROR"),
  );
  expect(validateCloseCatalog({ n: Number.MAX_SAFE_INTEGER })).toEqual(
    ok({ n: Number.MAX_SAFE_INTEGER }),
  );
  expect(
    validateCloseCatalog({ n: Number.MAX_SAFE_INTEGER + 1 }),
  ).toMatchObject(failure("VALIDATION_ERROR"));
  expect(
    validateCatalogTarget({ ...target, source: "deepseek-harness" }),
  ).toMatchObject(failure("VALIDATION_ERROR"));
  expect(
    validateReadCatalog({ ...target, mode: "refresh", continuation: projectB }),
  ).toMatchObject(failure("VALIDATION_ERROR"));
  expect(validateReadCatalog({ ...target, mode: "next" })).toMatchObject(
    failure("VALIDATION_ERROR"),
  );
  expect(
    validateReadCatalog({ ...target, mode: "next", continuation: projectB }),
  ).toEqual(ok({ ...target, mode: "next", continuation: projectB }));
  let readGetter = false;
  expect(
    validateCatalogTarget({
      viewId: projectA,
      get source() {
        readGetter = true;
        return "claude-code";
      },
    }),
  ).toMatchObject(failure("VALIDATION_ERROR"));
  expect(readGetter).toBe(false);
  const notice = {
    ...target,
    state: {
      source: "claude-code",
      status: "interrupted",
      reason: "service-unavailable",
      revision: 4,
    },
  };
  expect(validateCatalogInvalidation(notice)).toEqual(ok(notice));
  expect(
    validateCatalogInvalidation({
      ...notice,
      state: { ...notice.state, source: "codex" },
    }),
  ).toMatchObject(failure("VALIDATION_ERROR"));
  expect(
    validateCatalogInvalidation({
      ...notice,
      state: { ...notice.state, detail: "/private/example" },
    }),
  ).toMatchObject(failure("VALIDATION_ERROR"));
});

it("invalidates same-document A → B → A and rejects reused navigation numbers", async () => {
  const pendingB = barrier<Result<ProjectScope>>();
  const f = fixture({
    describeProject: (projectId) =>
      projectId === projectB
        ? pendingB.enter()
        : Promise.resolve(ok({ projectId, directoryIdentity })),
  });
  const originalA = await f.grant();
  const openB = f.catalog.open(f.owner, 1, projectB);
  await pendingB.entered;
  const currentA = (await f.open(2)).target;
  pendingB.resolve(ok({ projectId: projectB, directoryIdentity }));
  expect(currentA.viewId).not.toBe(originalA.viewId);
  await expect(openB).resolves.toMatchObject(
    failure("CONFLICT", "stale-navigation"),
  );
  await expect(f.catalog.close(f.owner, 2)).resolves.toMatchObject(
    failure("CONFLICT", "stale-navigation"),
  );
  await expect(f.catalog.open(f.owner, 1, projectA)).resolves.toMatchObject(
    failure("CONFLICT", "stale-navigation"),
  );
  await expect(f.refresh(originalA)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  await expect(f.refresh(currentA)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  expect(f.calls).toEqual([]);
  expect(await f.catalog.close(f.owner, 3)).toEqual(ok(null));
});

it("drops a document while project resolution is in progress", async () => {
  const project =
    barrier<
      Result<{ projectId: string; directoryIdentity: typeof directoryIdentity }>
    >();
  const f = fixture({ describeProject: () => project.enter() });
  const opening = f.catalog.open(f.owner, 1, projectA);
  await project.entered;
  f.catalog.dropOwner(f.owner);
  project.resolve(ok({ projectId: projectA, directoryIdentity }));
  await expect(opening).resolves.toMatchObject(failure("FORBIDDEN"));
});

it("shows fixed unavailable sources without examining the machine or reading a source", async () => {
  let preparations = 0;
  const f = fixture({
    prepareSource: async () => {
      preparations++;
      return ok({ available: false, reason: "not-integrated" });
    },
  });
  const { sources, target } = await f.open();
  expect(sources).toEqual([
    {
      source: "codex",
      status: "unavailable",
      reason: "endpoint-unavailable",
      revision: 0,
    },
    { source: "claude-code", status: "ungranted", reason: null, revision: 0 },
    {
      source: "deepseek-harness-desktop",
      status: "unavailable",
      reason: "not-integrated",
      revision: 0,
    },
    {
      source: "kimi-work",
      status: "unavailable",
      reason: "not-integrated",
      revision: 0,
    },
  ]);
  expect(
    value(await f.catalog.grant(f.owner, { ...target, source: "codex" })),
  ).toEqual({ granted: false, state: sources[0] });
  expect(preparations).toBe(0);
  expect(f.calls).toEqual([]);
});

it("does not show the dialog if an awaited source preparation was revoked", async () => {
  const prepare = barrier<Awaited<ReturnType<CatalogPorts["prepareSource"]>>>();
  let confirmations = 0;
  const f = fixture({
    prepareSource: () => prepare.enter(),
    confirmRead: async () => {
      confirmations++;
      return "approved";
    },
  });
  const { target } = await f.open();
  const granting = f.catalog.grant(f.owner, target);
  await prepare.entered;
  await f.catalog.revoke(f.owner, target);
  prepare.resolve(ok({ available: true, sourceInstance }));
  await expect(granting).resolves.toMatchObject(failure("FORBIDDEN"));
  expect(confirmations).toBe(0);
});

it("does not restore a grant after revoke while native confirmation is pending", async () => {
  const confirm = barrier<"approved">();
  const f = fixture({ confirmRead: () => confirm.enter() });
  const { target } = await f.open();
  const granting = f.catalog.grant(f.owner, target);
  await confirm.entered;
  await f.catalog.revoke(f.owner, target);
  confirm.resolve("approved");
  await expect(granting).resolves.toMatchObject(failure("FORBIDDEN"));
  await expect(f.refresh(target)).resolves.toMatchObject(failure("FORBIDDEN"));
  expect(f.calls).toEqual([]);
});

it.each([false, true])(
  "classifies a late grant when a replacement finishes (revoked: %s)",
  async (revoked) => {
    const first = barrier<"approved">();
    const second = barrier<"approved">();
    let confirmations = 0;
    const f = fixture({
      confirmRead: () =>
        ++confirmations === 1 ? first.enter() : second.enter(),
    });
    const { target } = await f.open();
    const old = f.catalog.grant(f.owner, target);
    await first.entered;
    if (revoked) await f.catalog.revoke(f.owner, target);
    const latest = f.catalog.grant(f.owner, target);
    await second.entered;
    if (!revoked) {
      second.resolve("approved");
      expect(value(await latest).granted).toBe(true);
    }
    first.resolve("approved");
    await expect(old).resolves.toMatchObject(
      revoked ? failure("FORBIDDEN") : failure("CONFLICT", "stale-operation"),
    );
    if (revoked) {
      second.resolve("approved");
      expect(value(await latest).granted).toBe(true);
    }
    expect(f.calls).toEqual([]);
  },
);

it("keeps cancellation idempotent but reports directories changed during confirmation", async () => {
  const confirm = barrier<"approved">();
  let valid = true;
  const f = fixture({
    confirmRead: () => confirm.enter(),
    verifyScope: async () => (valid ? null : "scope-unverified"),
  });
  const { target } = await f.open();
  const granting = f.catalog.grant(f.owner, target);
  await confirm.entered;
  valid = false;
  confirm.resolve("approved");
  expect(value(await granting)).toEqual({
    granted: false,
    state: {
      source: "claude-code",
      status: "unavailable",
      reason: "scope-unverified",
      revision: 1,
    },
  });
  expect(f.calls).toEqual([]);

  const cancelled = fixture({ confirmRead: async () => "cancelled" });
  const reopened = await cancelled.open();
  expect(
    value(await cancelled.catalog.grant(cancelled.owner, reopened.target)),
  ).toEqual({ granted: false, state: reopened.sources[1] });
});

it("advances offset past a filtered page and stops on a short observed page", async () => {
  const f = fixture({
    listPage: async (_scope, offset) =>
      ok(offset === 0 ? { rawCount: 1, excluded: 1, rows: [] } : page()),
  });
  const target = await f.grant();
  const filtered = value(await f.refresh(target));
  expect(filtered.rows).toEqual([]);
  expect(filtered.observedAt).toEqual(expect.any(String));
  expect(filtered.coverage).toEqual({
    pageRawCount: 1,
    pageExcludedCount: 1,
    pageDuplicateCount: 0,
    totalScannedPages: 1,
    totalScannedRawRows: 1,
    totalVisible: 0,
  });
  const empty = value(await f.next(target, continuation(filtered)));
  expect(f.calls.map(({ offset }) => offset)).toEqual([0, 1]);
  expect(empty.continuation).toBeNull();
  expect(empty.observedAt).toEqual(expect.any(String));
  expect(empty.coverage).toEqual({
    pageRawCount: 0,
    pageExcludedCount: 0,
    pageDuplicateCount: 0,
    totalScannedPages: 2,
    totalScannedRawRows: 1,
    totalVisible: 0,
  });
});

it("distinguishes equal short UUID prefixes and counts duplicates within the same refresh", async () => {
  const f = fixture({
    listPage: async (_scope, offset) =>
      ok(page([rootA, rootB, rootA.toUpperCase()][offset])),
  });
  const target = await f.grant();
  const first = value(await f.refresh(target));
  const second = value(await f.next(target, continuation(first)));
  const duplicate = value(await f.next(target, continuation(second)));
  expect(first.rows[0].displayLabel).toBe("12345678 · 1");
  expect(second.rows[0].displayLabel).toBe("12345678 · 2");
  expect(second.rows[0].key).not.toBe(first.rows[0].key);
  expect(first.rows[0]).toEqual({
    key: expect.any(String),
    displayLabel: "12345678 · 1",
    updatedAt: timestamp,
    archived: "unknown",
  });
  expect(first.coverage).toEqual({
    pageRawCount: 1,
    pageExcludedCount: 0,
    pageDuplicateCount: 0,
    totalScannedPages: 1,
    totalScannedRawRows: 1,
    totalVisible: 1,
  });
  expect(second.coverage).toEqual({
    pageRawCount: 1,
    pageExcludedCount: 0,
    pageDuplicateCount: 0,
    totalScannedPages: 2,
    totalScannedRawRows: 2,
    totalVisible: 2,
  });
  expect(duplicate.rows).toEqual([]);
  expect(duplicate.state.reason).toBe("changed-while-paging");
  expect(duplicate.coverage).toEqual({
    pageRawCount: 1,
    pageExcludedCount: 0,
    pageDuplicateCount: 1,
    totalScannedPages: 3,
    totalScannedRawRows: 3,
    totalVisible: 2,
  });
  const refreshed = value(await f.refresh(target));
  expect(refreshed.rows[0].displayLabel).toBe("12345678 · 1");
  expect(refreshed.rows[0].key).not.toBe(first.rows[0].key);
  expect(refreshed.coverage).toEqual(first.coverage);
  await expect(f.next(target, continuation(duplicate))).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
});

it("counts a duplicate of a new root on page two without marking a cross-page change", async () => {
  const priorRoots = Array.from(
    { length: 25 },
    (_, index) =>
      `87654321-abcd-4000-8000-${String(index + 1).padStart(12, "0")}`,
  );
  const f = fixture(
    {
      listPage: async (_scope, offset) =>
        ok(
          offset === 0 ? page(...priorRoots) : page(rootA, rootA.toUpperCase()),
        ),
    },
    25,
  );
  const target = await f.grant();
  const first = value(await f.refresh(target));
  const second = value(await f.next(target, continuation(first)));
  expect(first.rows).toHaveLength(25);
  expect(second.rows).toMatchObject([{ displayLabel: "12345678 · 26" }]);
  expect(second.state).toMatchObject({
    status: "partial",
    reason: "partial-coverage",
  });
  expect(second.coverage).toEqual({
    pageRawCount: 2,
    pageExcludedCount: 0,
    pageDuplicateCount: 1,
    totalScannedPages: 2,
    totalScannedRawRows: 27,
    totalVisible: 26,
  });
  expect(f.calls).toMatchObject([
    { offset: 0, limit: 25 },
    { offset: 25, limit: 25 },
  ]);
});

it("orders revisions and keeps coalesced refresh and unchanged revoke idempotent", async () => {
  const response = barrier<Result<ScopedPage>>();
  const f = fixture({ listPage: () => response.enter() });
  const { target, sources } = await f.open();
  const grant = value(await f.catalog.grant(f.owner, target));
  const first = f.refresh(target);
  await response.entered;
  const coalesced = f.refresh(target);
  response.resolve(ok(page(rootA)));
  const observed = value(await first);
  expect(await coalesced).toEqual(ok(observed));
  expect(f.calls).toHaveLength(1);
  expect(f.notices).toEqual([]);
  const revoked = value(await f.catalog.revoke(f.owner, target));
  const repeated = value(await f.catalog.revoke(f.owner, target));
  expect([
    sources[1].revision,
    grant.state.revision,
    observed.state.revision,
    revoked.state.revision,
    repeated.state.revision,
  ]).toEqual([0, 1, 3, 4, 4]);
  expect(f.notices).toEqual([{ ...target, state: revoked.state }]);
});

function failingNotification() {
  const attempted: CatalogInvalidation[] = [];
  const invalidate: CatalogPorts["invalidate"] = (_owner, notice) => {
    attempted.push(notice);
    throw new Error("/synthetic/private-window/notification-failed");
  };
  return { invalidate, attempted };
}

it("returns the committed revocation even when sending its notice throws", async () => {
  const { invalidate, attempted } = failingNotification();
  const f = fixture({ invalidate });
  const target = await f.grant();
  const cursor = continuation(value(await f.refresh(target)));
  const revoked = value(await f.catalog.revoke(f.owner, target));
  expect(revoked).toEqual({
    state: {
      source: target.source,
      status: "ungranted",
      reason: null,
      revision: 4,
    },
  });
  expect(attempted).toEqual([{ ...target, state: revoked.state }]);
  await expect(f.refresh(target)).resolves.toMatchObject(failure("FORBIDDEN"));
  expect(value(await f.catalog.grant(f.owner, target)).state.revision).toBe(5);
  await expect(f.next(target, cursor)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  expect(f.calls).toHaveLength(1);
});

it("returns the timeout empty page after a failed invalidation notice", async () => {
  const { invalidate, attempted } = failingNotification();
  const f = fixture({
    invalidate,
    listPage: async (_scope, offset) =>
      offset === 0
        ? ok(page(rootA))
        : {
            ok: false,
            error: {
              code: "SERVICE_UNAVAILABLE",
              reason: "timeout",
              message: "/synthetic/private-helper",
            },
          },
  });
  const target = await f.grant();
  const cursor = continuation(value(await f.refresh(target)));
  const interrupted = value(await f.next(target, cursor));
  expect(interrupted).toEqual({
    viewId: target.viewId,
    state: {
      source: target.source,
      status: "interrupted",
      reason: "timeout",
      revision: 5,
    },
    rows: [],
    observedAt: null,
    continuation: null,
    coverage: {
      pageRawCount: 0,
      pageExcludedCount: 0,
      pageDuplicateCount: 0,
      totalScannedPages: 0,
      totalScannedRawRows: 0,
      totalVisible: 0,
    },
  });
  expect(attempted).toEqual([{ ...target, state: interrupted.state }]);
  await expect(f.next(target, cursor)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  expect(f.calls).toHaveLength(2);
});

it("cancels active reads when an external invalidation notice throws", async () => {
  const { invalidate, attempted } = failingNotification();
  const pendingPage = barrier<Result<ScopedPage>>();
  const f = fixture({
    invalidate,
    listPage: (_scope, offset) =>
      offset === 0 ? Promise.resolve(ok(page(rootA))) : pendingPage.enter(),
  });
  const target = await f.grant();
  const cursor = continuation(value(await f.refresh(target)));
  const next = f.next(target, cursor);
  await pendingPage.entered;
  expect(
    f.catalog.invalidateSource(f.owner, target.source, "capture-locked"),
  ).toBeUndefined();
  expect(attempted).toEqual([
    {
      ...target,
      state: {
        source: target.source,
        status: "ungranted",
        reason: "capture-locked",
        revision: 5,
      },
    },
  ]);
  expect(f.calls[1].signal.aborted).toBe(true);
  pendingPage.resolve(ok(page(rootB)));
  await expect(next).resolves.toMatchObject(failure("FORBIDDEN"));
  await expect(f.next(target, cursor)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  expect(f.calls).toHaveLength(2);
});

it("allows one same-owner continuation, coalesces its pending requests and rejects consumed replay", async () => {
  const secondPage = barrier<Result<ScopedPage>>();
  const f = fixture({
    listPage: (_scope, offset) =>
      offset === 0 ? Promise.resolve(ok(page(rootA))) : secondPage.enter(),
  });
  const target = await f.grant();
  const cursor = continuation(value(await f.refresh(target)));
  const otherOwner = Symbol("another document");
  const otherTarget = await f.grant(0, otherOwner);
  await expect(f.next(target, cursor, otherOwner)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  await expect(f.next(otherTarget, cursor, otherOwner)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  await expect(f.next(target, projectB)).resolves.toMatchObject(
    failure("FORBIDDEN"),
  );
  expect(f.calls).toHaveLength(1);
  const pending = f.next(target, cursor);
  await secondPage.entered;
  const same = f.next(target, cursor);
  secondPage.resolve(ok(page(rootB)));
  const accepted = value(await pending);
  expect(await same).toEqual(ok(accepted));
  await expect(f.next(target, cursor)).resolves.toMatchObject(
    failure("CONFLICT", "stale-page"),
  );
  expect(accepted.rows).toHaveLength(1);
  expect(f.calls.map(({ offset }) => offset)).toEqual([0, 1]);
});

it("revokes a queued next before the provider receives a call", async () => {
  const verification = barrier<null>();
  let hold = false;
  const f = fixture({
    verifyScope: () => (hold ? verification.enter() : Promise.resolve(null)),
  });
  const target = await f.grant();
  const cursor = continuation(value(await f.refresh(target)));
  hold = true;
  const next = f.next(target, cursor);
  await verification.entered;
  await f.catalog.revoke(f.owner, target);
  verification.resolve(null);
  await expect(next).resolves.toMatchObject(failure("FORBIDDEN"));
  expect(f.calls.map(({ offset }) => offset)).toEqual([0]);
});

it.each(["refresh", "revoke", "lock", "drop"] as const)(
  "makes an old source page ineligible after %s",
  async (interruption) => {
    const pendingPage = barrier<Result<ScopedPage>>();
    const f = fixture({
      listPage: (_scope, offset) =>
        offset === 0 ? Promise.resolve(ok(page(rootA))) : pendingPage.enter(),
    });
    const target = await f.grant();
    const cursor = continuation(value(await f.refresh(target)));
    const old = f.next(target, cursor);
    await pendingPage.entered;
    if (interruption === "refresh") {
      expect(value(await f.refresh(target)).rows[0].displayLabel).toBe(
        "12345678 · 1",
      );
    } else if (interruption === "revoke") {
      await f.catalog.revoke(f.owner, target);
    } else if (interruption === "lock") {
      f.catalog.invalidateSource(f.owner, target.source, "capture-locked");
      expect(f.notices.at(-1)?.state).toMatchObject({
        status: "ungranted",
        reason: "capture-locked",
      });
    } else {
      f.catalog.dropOwner(f.owner);
    }
    expect(f.calls[1].signal.aborted).toBe(true);
    pendingPage.resolve(ok(page(rootB)));
    await expect(old).resolves.toMatchObject(
      interruption === "refresh"
        ? failure("CONFLICT", "stale-operation")
        : failure("FORBIDDEN"),
    );
    if (interruption !== "refresh") {
      await expect(f.refresh(target)).resolves.toMatchObject(
        failure("FORBIDDEN"),
      );
    }
  },
);

it("clears valid rows when a post-page scope check fails and publishes a matching invalidation", async () => {
  let valid = true;
  const f = fixture({
    verifyScope: async () => (valid ? null : "scope-unverified"),
    listPage: async () => {
      valid = false;
      return ok(page(rootA));
    },
  });
  const target = await f.grant();
  const result = value(await f.refresh(target));
  expect(result).toEqual({
    viewId: target.viewId,
    state: {
      source: target.source,
      status: "unavailable",
      reason: "scope-unverified",
      revision: 3,
    },
    rows: [],
    observedAt: null,
    continuation: null,
    coverage: {
      pageRawCount: 0,
      pageExcludedCount: 0,
      pageDuplicateCount: 0,
      totalScannedPages: 0,
      totalScannedRawRows: 0,
      totalVisible: 0,
    },
  });
  expect(f.notices).toEqual([{ ...target, state: result.state }]);
  await expect(f.refresh(target)).resolves.toMatchObject(failure("FORBIDDEN"));
});

it.each([
  "timeout",
  "transport-lost",
  "auth-required",
  "quota",
  "provider-refused",
  "unknown",
] as const)(
  "publishes only the safe interruption reason for a %s source error",
  async (reason) => {
    const f = fixture({
      listPage: async () => ({
        ok: false,
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "/private/source payload",
          reason,
        },
      }),
    });
    const target = await f.grant();
    const result = value(await f.refresh(target));
    expect(result.state).toMatchObject({
      status: "interrupted",
      reason: reason === "unknown" ? "source-error" : reason,
    });
    expect(JSON.stringify(result)).not.toContain("/private");
    expect(result.rows).toEqual([]);
    expect(result.coverage.totalScannedPages).toBe(0);
    expect(f.notices).toEqual([{ ...target, state: result.state }]);
  },
);

it.each([
  { rawCount: 2, rows: [], excluded: 2 },
  { rawCount: 1, rows: [], excluded: 0 },
  { ...page(rootA), unexpected: "/private/source" },
  {
    rawCount: 1,
    rows: [{ ...page(rootA).rows[0], unexpected: "/private/source" }],
    excluded: 0,
  },
  {
    rawCount: 1,
    rows: [{ uuid: rootA, updatedAt: "not a date", archived: "unknown" }],
    excluded: 0,
  },
])("interrupts a malformed provider projection (%j)", async (malformed) => {
  const f = fixture({ listPage: async () => ok(malformed as ScopedPage) });
  const target = await f.grant();
  const result = value(await f.refresh(target));
  expect(result.state).toMatchObject({
    status: "interrupted",
    reason: "invalid-response",
  });
  expect(result.rows).toEqual([]);
  expect(result.observedAt).toBeNull();
});

it("rejects a projected row accessor without invoking it", async () => {
  let accessed = false;
  const f = fixture({
    listPage: async () =>
      ok({
        rawCount: 1,
        excluded: 0,
        rows: [
          {
            uuid: rootA,
            archived: "unknown",
            get updatedAt() {
              accessed = true;
              return timestamp;
            },
          },
        ],
      }),
  });
  const target = await f.grant();
  const result = value(await f.refresh(target));
  expect(result.state).toMatchObject({
    status: "interrupted",
    reason: "invalid-response",
  });
  expect(accessed).toBe(false);
});

it.each([1, 25] as const)(
  "stops at 80 source pages with size %i even if all pages are full",
  async (pageSize) => {
    const f = fixture(
      {
        listPage: async () =>
          ok({ rawCount: pageSize, excluded: pageSize, rows: [] }),
      },
      pageSize,
    );
    const target = await f.grant();
    let current = value(await f.refresh(target));
    for (let index = 1; index < 80; index++) {
      current = value(await f.next(target, continuation(current)));
    }
    expect(current.continuation).toBeNull();
    expect(current.state).toMatchObject({
      status: "partial",
      reason: "budget",
    });
    expect(current.coverage).toEqual({
      pageRawCount: pageSize,
      pageExcludedCount: pageSize,
      pageDuplicateCount: 0,
      totalScannedPages: 80,
      totalScannedRawRows: 80 * pageSize,
      totalVisible: 0,
    });
    expect(f.calls).toHaveLength(80);
    expect(f.calls[79]).toMatchObject({
      offset: 79 * pageSize,
      limit: pageSize,
    });
  },
);
