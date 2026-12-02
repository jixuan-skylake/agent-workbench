/** Use a controllable utility transport to exercise failure timing without a real 10s wait. */
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { CoordinatorClient } from "../../src/main/coordinator-client.js";

class Transport extends EventEmitter {
  postMessage = vi.fn(() => true);
  kill = vi.fn(() => true);

  ready(result: unknown = { ok: true, value: null }) {
    this.emit("message", { id: "ready", result });
  }
}

afterEach(() => vi.useRealTimers());

it("waits for ready and routes a response by its private request ID", async () => {
  const transport = new Transport();
  const client = new CoordinatorClient(transport);
  const result = client.call("listConnections");
  expect(transport.postMessage).not.toHaveBeenCalled();
  transport.ready();
  await Promise.resolve();
  const [{ id, method, args }] = transport.postMessage.mock
    .calls[0] as unknown as [{ id: string; method: string; args: unknown[] }];
  expect({ method, args }).toEqual({ method: "listConnections", args: [] });
  transport.emit("message", {
    id: "unrelated",
    result: { ok: true, value: [1] },
  });
  transport.emit("message", { id, result: { ok: true, value: [] } });
  await expect(result).resolves.toEqual({ ok: true, value: [] });
});

it.each(["schema-newer", "corrupt", "unknown-schema", "wal-unverified"])(
  "preserves safe startup reason %s and sends no commands",
  async (reason) => {
    const transport = new Transport();
    const client = new CoordinatorClient(transport);
    transport.ready({
      ok: false,
      error: { code: "STORAGE_ERROR", message: "安全信息", reason },
    });
    await expect(client.call("listProjects")).resolves.toEqual({
      ok: false,
      error: { code: "STORAGE_ERROR", message: "安全信息", reason },
    });
    expect(transport.postMessage).not.toHaveBeenCalled();
  },
);

it("marks every pending result unknown at ten seconds, kills once and never replays", async () => {
  vi.useFakeTimers();
  const transport = new Transport();
  const client = new CoordinatorClient(transport);
  transport.ready();
  const a = client.call("listConnections");
  const b = client.call("listProjects");
  await vi.advanceTimersByTimeAsync(9999);
  expect(transport.kill).not.toHaveBeenCalled();
  expect(transport.postMessage).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  const unknown = {
    ok: false,
    error: { code: "SERVICE_UNAVAILABLE", reason: "outcome-unknown" },
  };
  await expect(a).resolves.toMatchObject(unknown);
  await expect(b).resolves.toMatchObject(unknown);
  expect(transport.kill).toHaveBeenCalledTimes(1);
  transport.ready();
  await expect(client.call("listProjects")).resolves.toMatchObject({
    ok: false,
    error: { code: "SERVICE_UNAVAILABLE" },
  });
  expect(transport.postMessage).toHaveBeenCalledTimes(2);
});

it("distinguishes an exit before readiness from pending operations with unknown outcomes", async () => {
  const startupTransport = new Transport();
  const startupClient = new CoordinatorClient(startupTransport);
  startupTransport.emit("exit", 1);
  await expect(startupClient.call("listProjects")).resolves.toMatchObject({
    ok: false,
    error: { code: "SERVICE_UNAVAILABLE" },
  });
  const runningTransport = new Transport();
  const runningClient = new CoordinatorClient(runningTransport);
  runningTransport.ready();
  const pending = runningClient.call("listProjects");
  await Promise.resolve();
  runningTransport.emit("exit", 1);
  await expect(pending).resolves.toMatchObject({
    ok: false,
    error: { code: "SERVICE_UNAVAILABLE", reason: "outcome-unknown" },
  });
  expect(runningTransport.kill).not.toHaveBeenCalled();
});

it("requests close before killing, with bounded cleanup when the worker is silent", async () => {
  vi.useFakeTimers();
  const transport = new Transport();
  const client = new CoordinatorClient(transport);
  transport.ready();
  const closing = client.close();
  await vi.advanceTimersByTimeAsync(0);
  expect(transport.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ method: "close", args: [] }),
  );
  expect(transport.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1500);
  await closing;
  expect(transport.kill).toHaveBeenCalledTimes(1);
});
