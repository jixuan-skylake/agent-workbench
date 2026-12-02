/**
 * Electron utility entry point and the only desktop process that opens SQLite.
 * The main process supplies the app data and native binding paths as private
 * arguments. This port accepts only named store operations and sends safe
 * results. A successful handshake means all database startup checks finished.
 */
import { isAbsolute } from "node:path";
import type { Result, StoredProjectSnapshot } from "../shared/contracts.js";
import type {
  CoordinatorCommands,
  WorkerRuntime,
} from "../main/coordinator-client.js";
import { WorkbenchStore, WorkbenchStoreStartupError } from "./store.js";

type Method = keyof CoordinatorCommands;

function operations(store: WorkbenchStore): {
  [M in Method]: (
    ...args: CoordinatorCommands[M][0]
  ) => Result<CoordinatorCommands[M][1]>;
} {
  return {
    registerConnection: (input) => store.registerConnection(input),
    listConnections: () => store.listConnections(),
    lookupCreateReceipt: (requestId, input) =>
      // Store checks the command operation/digest before returning a receipt,
      // so this typed route can only return a previously stored create result.
      (store.lookupReceipt(
        requestId,
        input,
      ) as Result<StoredProjectSnapshot> | null) ?? { ok: true, value: null },
    createProject: (input, directory) => store.createProject(input, directory),
    listProjects: () => store.listProjects(),
    getProject: (input) => store.getProject(input),
    addMember: (input) => store.addMember(input),
    listEvents: (input) => store.listEvents(input),
    close: () => {
      store.close();
      return { ok: true, value: null };
    },
  };
}

const messageFailure = {
  ok: false,
  error: { code: "VALIDATION_ERROR", message: "内部协调请求无效。" },
} as const;
const storageFailure = {
  ok: false,
  error: { code: "STORAGE_ERROR", message: "本地记录暂时无法保存或读取。" },
} as const;

function start(): void {
  const port = process.parentPort;
  if (!port)
    throw new Error("Workbench coordinator requires Electron utilityProcess.");
  const [, , databasePath, nativeBinding] = process.argv;

  try {
    if (
      !databasePath ||
      !nativeBinding ||
      !isAbsolute(databasePath) ||
      !isAbsolute(nativeBinding)
    ) {
      throw new WorkbenchStoreStartupError("open-failed");
    }
    const store = new WorkbenchStore(databasePath, { nativeBinding });
    const routes = operations(store);
    let closing = false;
    port.on("message", ({ data }: { data: unknown }) => {
      if (
        closing ||
        !data ||
        typeof data !== "object" ||
        !("id" in data) ||
        typeof data.id !== "string"
      )
        return;
      const { id } = data;
      if (
        !("method" in data) ||
        typeof data.method !== "string" ||
        !Object.hasOwn(routes, data.method) ||
        !("args" in data) ||
        !Array.isArray(data.args)
      ) {
        port.postMessage({ id, result: messageFailure });
        return;
      }
      const method = data.method as Method;
      const handler = routes[method] as (...args: unknown[]) => Result<unknown>;
      if (data.args.length !== handler.length) {
        port.postMessage({ id, result: messageFailure });
        return;
      }
      try {
        if (method === "close") closing = true;
        const result = handler(...data.args);
        port.postMessage({ id, result });
      } catch {
        // Do not expose a native error, stack, SQL or internal path.
        port.postMessage({ id, result: storageFailure });
      }
    });
    const runtime: WorkerRuntime = {
      arch: process.arch,
      electron: process.versions.electron ?? "",
      node: process.versions.node,
      modules: process.versions.modules,
      napi: process.versions.napi ?? "",
    };
    port.postMessage({ id: "ready", result: { ok: true, value: runtime } });
  } catch (error) {
    const failure =
      error instanceof WorkbenchStoreStartupError
        ? error
        : new WorkbenchStoreStartupError("open-failed");
    port.postMessage({
      id: "ready",
      result: {
        ok: false,
        error: {
          code: failure.code,
          message: failure.message,
          reason: failure.reason,
        },
      },
    });
  }
}

start();
