/** Exercise the public dispatch boundary against a real temporary SQLite store. */
import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { WorkbenchStore } from "../../src/coordinator/store.js";
import { WorkbenchBridge } from "../../src/main/bridge.js";
import { DirectoryLeases } from "../../src/main/directories.js";
import type { CreateProject } from "../../src/shared/contracts.js";

const url = "file:///task-local/index.html";
const first = { mainFrame: { url } };
const second = { mainFrame: { url } };
const event = (sender = first, senderFrame = sender.mainFrame) => ({
  sender,
  senderFrame,
});
const failure = (code: string) => ({ ok: false, error: { code } });
const value = <T>(
  result: { ok: true; value: T } | { ok: false; error: unknown },
): T => {
  if (!result.ok) throw new Error(JSON.stringify(result.error));
  return result.value;
};

let area: string;
let target: string;
let selected: string;
let store: WorkbenchStore;
let bridge: WorkbenchBridge;
let connectionId: string;
let now = 0;
let dialog: () => Promise<string | null>;
let beforeCreate: () => Promise<void>;
const call = vi.fn(async (method: string, ...args: unknown[]) => {
  if (method === "lookupReceipt") {
    const payload = args[0] as { requestId: string };
    return (
      store.lookupReceipt(payload.requestId, payload) ?? {
        ok: true,
        value: null,
      }
    );
  }
  if (method === "registerConnection") return store.registerConnection(args[0]);
  if (method === "addMember") return store.addMember(args[0]);
  if (method === "createProject") {
    await beforeCreate();
    return store.createProject(
      args[0],
      args[1] as Parameters<WorkbenchStore["createProject"]>[1],
    );
  }
  if (method === "getProject") return store.getProject(args[0]);
  if (method === "listProjects") return store.listProjects();
  throw new Error("Unexpected coordinator command in bridge fixture");
});

beforeEach(async () => {
  area = await mkdtemp(join(tmpdir(), "aw-bridge-"));
  target = join(area, "target");
  selected = join(area, "selected");
  await mkdir(target);
  await symlink(target, selected);
  store = new WorkbenchStore(join(area, "records.sqlite"));
  connectionId = value(
    store.registerConnection({
      requestId: randomUUID(),
      name: "本地登记",
      provider: "codex",
    }),
  ).id;
  beforeCreate = async () => {};
  now = 0;
  call.mockClear();
  dialog = async () => selected;
  bridge = new WorkbenchBridge(
    { call } as unknown as ConstructorParameters<typeof WorkbenchBridge>[0],
    new DirectoryLeases(() => now),
    url,
  );
  bridge.addWindow(first, () => dialog());
  bridge.addWindow(second, () => dialog());
});

afterEach(async () => {
  first.mainFrame.url = url;
  store.close();
  await rm(area, { recursive: true, force: true });
});

async function request(sender = first): Promise<CreateProject> {
  const choice = value(await bridge.invoke("chooseDirectory", event(sender)))!;
  return {
    requestId: randomUUID(),
    name: "  项目  ",
    directoryToken: choice.token,
    members: [{ connectionId, name: "主协调", role: "coordinator" }],
  };
}

it("rejects foreign windows, subframes, missing frames and nearby URL strings before receipt lookup", async () => {
  const input = await request();
  for (const source of [
    event({ mainFrame: { url } }),
    event(first, { url }),
    { sender: first, senderFrame: null },
  ]) {
    await expect(
      bridge.invoke("createProject", source, input),
    ).resolves.toMatchObject(failure("FORBIDDEN"));
  }
  first.mainFrame.url = url + "?unknown=1";
  await expect(
    bridge.invoke("createProject", event(), input),
  ).resolves.toMatchObject(failure("FORBIDDEN"));
  expect(call).not.toHaveBeenCalled();
});

it("rejects raw path arguments, extra arguments and over-budget payloads", async () => {
  const input = await request();
  for (const payload of [
    { ...input, path: selected },
    { ...input, name: "x".repeat(65536) },
  ]) {
    await expect(
      bridge.invoke("createProject", event(), payload),
    ).resolves.toMatchObject(failure("VALIDATION_ERROR"));
  }
  await expect(
    bridge.invoke("listProjects", event(), { path: selected }),
  ).resolves.toMatchObject(failure("VALIDATION_ERROR"));
  expect(call).not.toHaveBeenCalled();
});

it("replays the same normalized durable receipt after expiry in another trusted window", async () => {
  const input = await request();
  const original = value(await bridge.invoke("createProject", event(), input));
  expect(original).toMatchObject({
    project: { name: "项目" },
    directoryStatus: "available",
  });
  await rename(target, join(area, "moved"));
  now += 6 * 60 * 1000;
  const replay = value(
    await bridge.invoke("createProject", event(second), {
      ...input,
      name: "项目",
    }),
  );
  expect(replay).toEqual({ ...original, directoryStatus: "unavailable" });
  expect(
    value(
      await bridge.invoke("getProject", event(), {
        projectId: original.project.id,
      }),
    ),
  ).toEqual(replay);
  expect(value(await bridge.invoke("listProjects", event()))).toEqual([
    original.project,
  ]);
  await expect(
    bridge.invoke("createProject", event(second), {
      ...input,
      name: "其它载荷",
    }),
  ).resolves.toMatchObject(failure("CONFLICT"));
});

it("does not consume a failed submission or authorize a different window", async () => {
  const input = await request();
  await expect(
    bridge.invoke("createProject", event(second), input),
  ).resolves.toMatchObject(failure("FORBIDDEN"));
  const replacement = join(area, "replacement");
  await mkdir(replacement);
  await unlink(selected);
  await symlink(replacement, selected);
  await expect(
    bridge.invoke("createProject", event(), input),
  ).resolves.toMatchObject(failure("DIRECTORY_UNAVAILABLE"));
  await unlink(selected);
  await symlink(target, selected);
  await expect(
    bridge.invoke("createProject", event(), input),
  ).resolves.toMatchObject({ ok: true });
  await expect(
    bridge.invoke("createProject", event(), {
      ...input,
      requestId: randomUUID(),
    }),
  ).resolves.toMatchObject(failure("DIRECTORY_EXPIRED"));
});

it("shares the same-owner operation, conflicts on different payload, and cannot share an uncommitted authorization across windows", async () => {
  const input = await request();
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  beforeCreate = async () => {
    entered.resolve();
    await gate.promise;
  };
  const firstResult = bridge.invoke("createProject", event(), input);
  await entered.promise;
  const duplicate = bridge.invoke("createProject", event(), {
    ...input,
    name: input.name.trim(),
  });
  await expect(
    bridge.invoke("createProject", event(), { ...input, name: "changed" }),
  ).resolves.toMatchObject({
    ok: false,
    error: {
      code: "CONFLICT",
      field: "requestId",
      message: "此请求标识已用于不同的操作或内容。",
    },
  });
  await expect(
    bridge.invoke("createProject", event(second), input),
  ).resolves.toMatchObject(failure("FORBIDDEN"));
  gate.resolve();
  expect(await firstResult).toEqual(await duplicate);
  expect(
    call.mock.calls.filter(([method]) => method === "createProject"),
  ).toHaveLength(1);
});

it("serializes distinct request IDs that name aliases for the same live directory", async () => {
  const one = await request();
  dialog = async () => target;
  const two = await request(second);
  const results = await Promise.all([
    bridge.invoke("createProject", event(), one),
    bridge.invoke("createProject", event(second), two),
  ]);
  expect(results[0]).toMatchObject({ ok: true });
  expect(results[1]).toMatchObject(failure("PROJECT_EXISTS"));
});

it("allows one native dialog and discards completed choices belonging to a reloaded document", async () => {
  const pending = Promise.withResolvers<string | null>();
  dialog = () => pending.promise;
  const choice = bridge.invoke("chooseDirectory", event());
  await expect(
    bridge.invoke("chooseDirectory", event(second)),
  ).resolves.toMatchObject(failure("CONFLICT"));
  bridge.reloadWindow(first);
  pending.resolve(selected);
  await expect(choice).resolves.toMatchObject(failure("FORBIDDEN"));
});

it("retains the current lease when the native chooser is canceled", async () => {
  const input = await request();
  dialog = async () => null;
  await expect(bridge.invoke("chooseDirectory", event())).resolves.toEqual({
    ok: true,
    value: null,
  });
  await expect(
    bridge.invoke("createProject", event(), input),
  ).resolves.toMatchObject({ ok: true });
});

// Effective-mode assertions require an ordinary POSIX user.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "checks read and search permission on choice, submission and both snapshot paths",
  async () => {
    const input = await request();
    await chmod(target, 0o000);
    try {
      await expect(
        bridge.invoke("chooseDirectory", event(second)),
      ).resolves.toMatchObject(failure("DIRECTORY_UNAVAILABLE"));
      await expect(
        bridge.invoke("createProject", event(), input),
      ).resolves.toMatchObject(failure("DIRECTORY_UNAVAILABLE"));
      expect(
        call.mock.calls.some(([method]) => method === "createProject"),
      ).toBe(false);
    } finally {
      await chmod(target, 0o700);
    }
    const created = value(await bridge.invoke("createProject", event(), input));
    expect(created.directoryStatus).toBe("available");
    const get = () =>
      bridge.invoke("getProject", event(), { projectId: created.project.id });
    const replay = () => bridge.invoke("createProject", event(second), input);
    await chmod(target, 0o000);
    try {
      await expect(get()).resolves.toMatchObject({
        ok: true,
        value: { directoryStatus: "unavailable" },
      });
      await expect(replay()).resolves.toMatchObject({
        ok: true,
        value: { directoryStatus: "unavailable" },
      });
    } finally {
      await chmod(target, 0o700);
    }
    await expect(get()).resolves.toMatchObject({
      ok: true,
      value: { directoryStatus: "available" },
    });
    await expect(replay()).resolves.toMatchObject({
      ok: true,
      value: { directoryStatus: "available" },
    });
  },
);

function ledgerCounts(): number[] {
  const db = new Database(join(area, "records.sqlite"), { readonly: true });
  try {
    return [
      "connections",
      "projects",
      "project_members",
      "events",
      "command_receipts",
    ].map(
      (table) =>
        db
          .prepare<[], { count: number }>(
            `SELECT COUNT(*) AS count FROM ${table}`,
          )
          .get()!.count,
    );
  } finally {
    db.close();
  }
}

it("recovers existing receipts across documents without writing or consuming a live project token", async () => {
  const options = { recoveryOnly: true };
  const missing = {
    ok: false,
    error: { code: "NOT_FOUND", reason: "receipt-not-found" },
  };
  const register = {
    requestId: randomUUID(),
    name: "真实连接",
    provider: "codex",
  };
  const project = await request();
  let counts = ledgerCounts();
  await expect(
    bridge.invoke("registerConnection", event(), register, options),
  ).resolves.toMatchObject(missing);
  await expect(
    bridge.invoke("createProject", event(), project, options),
  ).resolves.toMatchObject(missing);
  expect(ledgerCounts()).toEqual(counts);
  expect(call.mock.calls.every(([method]) => method === "lookupReceipt")).toBe(
    true,
  );
  const connection = value(
    await bridge.invoke("registerConnection", event(), register),
  );
  const created = value(await bridge.invoke("createProject", event(), project));
  const add = {
    requestId: randomUUID(),
    projectId: created.project.id,
    connectionId: connection.id,
    name: "验证者",
    role: "tester",
  };
  counts = ledgerCounts();
  await expect(
    bridge.invoke("addMember", event(), add, options),
  ).resolves.toMatchObject(missing);
  expect(ledgerCounts()).toEqual(counts);
  const member = value(await bridge.invoke("addMember", event(), add));
  const beforeRecovery = ledgerCounts();
  await expect(
    bridge.invoke("registerConnection", event(second), register, options),
  ).resolves.toEqual({ ok: true, value: connection });
  await expect(
    bridge.invoke("createProject", event(second), project, options),
  ).resolves.toEqual({ ok: true, value: created });
  await expect(
    bridge.invoke("addMember", event(second), add, options),
  ).resolves.toEqual({ ok: true, value: member });
  await expect(
    bridge.invoke(
      "addMember",
      event(second),
      { ...add, name: "换名称" },
      options,
    ),
  ).resolves.toMatchObject(failure("CONFLICT"));
  expect(ledgerCounts()).toEqual(beforeRecovery);
});

it("rejects malformed explicit recovery options and additional arguments before calling SQLite", async () => {
  const input = { requestId: randomUUID(), name: "连接", provider: "codex" };
  for (const options of [
    {},
    { recoveryOnly: false },
    { recoveryOnly: true, path: "/synthetic" },
    undefined,
    null,
    true,
  ]) {
    await expect(
      bridge.invoke("registerConnection", event(), input, options),
    ).resolves.toMatchObject(failure("VALIDATION_ERROR"));
  }
  await expect(
    bridge.invoke(
      "registerConnection",
      event(),
      input,
      { recoveryOnly: true },
      "extra",
    ),
  ).resolves.toMatchObject(failure("VALIDATION_ERROR"));
  await expect(
    bridge.invoke(
      "getProject",
      event(),
      { projectId: randomUUID() },
      { recoveryOnly: true },
    ),
  ).resolves.toMatchObject(failure("VALIDATION_ERROR"));
  expect(call).not.toHaveBeenCalled();
});
