/**
 * Sandboxed, single-file preload. The page receives exactly the app's typed
 * commands. IPC channels and Electron objects remain in the isolated world.
 */
import { contextBridge, ipcRenderer } from "electron";
import { validateCatalogInvalidation } from "../shared/catalog.js";
import type { Result, WorkbenchAPI } from "../shared/contracts.js";

async function invoke<T>(
  method: Exclude<keyof WorkbenchAPI, "onCatalogInvalidated">,
  args: unknown[],
): Promise<Result<T>> {
  try {
    // Forward argument count as well as values. Main performs source and form
    // validation, including rejecting arguments on no-argument capabilities.
    return await ipcRenderer.invoke(`workbench:${method}`, ...args);
  } catch (error) {
    // Non-cloneable input can fail before reaching main. Across either failure
    // path the renderer receives a domain result without an internal stack.
    if (
      error instanceof Error &&
      error.message === "An object could not be cloned."
    ) {
      return {
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "请求必须使用可传输的数据。",
        },
      };
    }
    return {
      ok: false,
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "无法联系本地工作台，请完整重启应用。",
      },
    };
  }
}

const bridge: WorkbenchAPI = {
  registerConnection: (...args) => invoke("registerConnection", args),
  listConnections: (...args) => invoke("listConnections", args),
  chooseDirectory: (...args) => invoke("chooseDirectory", args),
  createProject: (...args) => invoke("createProject", args),
  listProjects: (...args) => invoke("listProjects", args),
  getProject: (...args) => invoke("getProject", args),
  addMember: (...args) => invoke("addMember", args),
  listEvents: (...args) => invoke("listEvents", args),
  openCatalog: (...args) => invoke("openCatalog", args),
  closeCatalog: (...args) => invoke("closeCatalog", args),
  grantCatalogSource: (...args) => invoke("grantCatalogSource", args),
  revokeCatalogSource: (...args) => invoke("revokeCatalogSource", args),
  readCatalog: (...args) => invoke("readCatalog", args),
  onCatalogInvalidated: (listener) => {
    if (typeof listener !== "function")
      throw new TypeError("需要通知监听函数。");
    // Only pass the allowlisted plain DTO. The wrapper never leaks the IPC
    // event and each returned cleanup removes only this registration.
    const channel = "workbench:catalog-invalidated";
    const receive = (_event: unknown, data: unknown) => {
      const result = validateCatalogInvalidation(data);
      if (!result.ok) return;
      try {
        listener(result.value);
      } catch {
        // Renderer callbacks are isolated so one cannot interrupt another
        // subscriber before the invalidation reaches its own wrapper.
      }
    };
    ipcRenderer.on(channel, receive);
    return () => {
      ipcRenderer.removeListener(channel, receive);
    };
  },
};

contextBridge.exposeInMainWorld("workbench", bridge);
