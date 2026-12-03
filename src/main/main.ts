/**
 * Desktop bootstrap: one application instance, one database utility process and
 * registered sandboxed windows. Project roots are never used as application
 * working directories. SQLite and provider processes stay outside this window
 * and no public endpoint can launch a command or read a project file.
 *
 * Codex catalog (P3): exactly one CodexCatalogClient per launch. Production
 * builds it disabled (realProfileApproved is false) and does not wire it into
 * the bridge, so Codex is shown as "disabled" and nothing is inspected or
 * started; it still joins the Quit barrier. Only the strict test gate in
 * codex-catalog-mode.ts can select the synthetic G2 construct or the
 * prepared G3 candidate. Both first pass the same per-run test gate (private
 * area and userData, the trusted runner's run record, a launch claimed once);
 * the synthetic construct then runs the frozen helper bytes and journals its
 * own children, the G3 candidate binds the runner's sample hash. A fixture
 * supplies G2's simulated paths. Neither renderer, IPC, fixture nor sample
 * controls the real profile, command or executable code. Codex consent
 * uses its own native sheet, a lost Codex reader clears
 * only its own grant, and Quit completes only after every owned process
 * (coordinator, Claude utility, Codex helper) has actually exited.
 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  session,
  utilityProcess,
} from "electron";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { methods, WorkbenchBridge } from "./bridge.js";
import { ClaudeCatalogClient } from "./claude-catalog-client.js";
import {
  createClaudeSourceAdapter,
  createCodexSourceAdapter,
  type CodexCatalogSourceAdapter,
} from "./catalog-ports.js";
import { CodexCatalogClient } from "./codex-catalog-client.js";
import {
  TEST_USER_DATA_FLAG,
  closeOwnedCatalogProcesses,
  codexConsentOptions,
  createSyntheticCodexConstruct,
  planCodexConstruct,
  restrictCodexAdapterToProject,
  selectCodexCatalogMode,
} from "./codex-catalog-mode.js";
import { CoordinatorClient } from "./coordinator-client.js";
import { DirectoryLeases } from "./directories.js";
import { loadRendererResources } from "./resources.js";

const applicationName = "Agent Workbench";
const rendererRoot = join(__dirname, "../renderer");
const devURL = "http://127.0.0.1:5173/";
const useDevServer =
  !app.isPackaged && process.argv.includes(`--workbench-dev-url=${devURL}`);
const testMode = !app.isPackaged && process.env.NODE_ENV === "test";
const testUserDataPrefix = TEST_USER_DATA_FLAG;
const testUserData = testMode
  ? process.argv
      .find((arg) => arg.startsWith(testUserDataPrefix))
      ?.slice(testUserDataPrefix.length)
  : undefined;
const testHidden =
  testUserData !== undefined &&
  process.argv.includes("--workbench-test-hidden");
let coordinator: CoordinatorClient | undefined;
// One reader for the full main lifetime. Neither a reload nor closing the last
// window can retire its unconfirmed-exit barrier or select a new worker.
const claudeCatalog = new ClaudeCatalogClient((env) =>
  utilityProcess.fork(join(__dirname, "../catalog/claude-worker.cjs"), [], {
    cwd: __dirname,
    env,
    stdio: "ignore",
    serviceName: "Agent Workbench local catalog",
  }),
);
// Real-profile Codex reads stay off until the final dual review and the
// user's consent to this real profile. Flipping this is a reviewed change.
const realProfileApproved = false;
const codexMode = selectCodexCatalogMode({
  isPackaged: app.isPackaged,
  nodeEnv: process.env.NODE_ENV,
  testUserData,
  argv: process.argv,
});
// Assigned once in start(), before any window or utility exists.
let codexCatalog: CodexCatalogClient | undefined;
let sealCatalog: (() => void) | undefined;
let shuttingDown = false;
let closingUtilities = false;
let shutdownComplete = false;

function configureStorage(): void {
  app.setName(applicationName);
  if (testUserData !== undefined) {
    if (!isAbsolute(testUserData))
      throw new Error("Test userData path must be absolute.");
    app.setPath("userData", testUserData);
  }
}

function lockWindow(window: BrowserWindow, bridge: WorkbenchBridge): void {
  const contents = window.webContents;
  let confirmingCatalog = false;
  const registerDocument = () =>
    bridge.addWindow(
      contents,
      async () => {
        if (window.isDestroyed()) return null;
        const result = await dialog.showOpenDialog(window, {
          title: "选择项目文件夹",
          properties: ["openDirectory"],
        });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      {
        isLive: () => !window.isDestroyed() && !contents.isDestroyed(),
        async confirmRead(scope) {
          if (confirmingCatalog || window.isDestroyed()) return "cancelled";
          confirmingCatalog = true;
          try {
            // Bind the sheet to the original BrowserWindow. The main process
            // supplies the exact verified directory and default profile.
            const answer = await dialog.showMessageBox(window, {
              type: "question",
              title: "允许读取 Claude Code 根会话",
              message: "允许 Claude Code SDK 读取此项目的根会话？",
              detail: [
                `项目目录：${scope.directoryIdentity.canonicalPath}`,
                `本机默认 Claude 历史目录：${scope.sourceInstance.configRoot}`,
                "SDK 按默认历史目录和项目分类读取，过程中可能短暂读取对话片段。路径编码同名、共享或迁移历史可能落入同一项目分类；此授权基于 SDK 分类。",
                "工作台只显示根会话的短 ID、更新时间和归档状态。这些信息留在本机，不转给其他供应商。",
                "在其他 App 输入密码或密钥前，请先在会话页撤回读取权限。",
              ].join("\n\n"),
              buttons: ["取消", "允许读取根会话"],
              defaultId: 0,
              cancelId: 0,
            });
            return answer.response === 1 ? "approved" : "cancelled";
          } finally {
            confirmingCatalog = false;
          }
        },
        async confirmCodexRead(scope) {
          // Same per-window guard: one native sheet at a time, any source.
          if (confirmingCatalog || window.isDestroyed()) return "cancelled";
          confirmingCatalog = true;
          try {
            // Codex-only wording; cancel is the default and the cancel id.
            const answer = await dialog.showMessageBox(window, {
              ...codexConsentOptions(scope),
            });
            return answer.response === 1 ? "approved" : "cancelled";
          } finally {
            confirmingCatalog = false;
          }
        },
        sendInvalidation: (notice) =>
          contents.mainFrame.send("workbench:catalog-invalidated", notice),
      },
    );
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-attach-webview", (event) => event.preventDefault());
  contents.on("will-redirect", (event) => event.preventDefault());
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-frame-navigate", (event) => event.preventDefault());
  contents.on("did-start-navigation", (event) => {
    // Do not admit the outgoing page into the new owner while a reload is
    // provisional. Register a fresh owner only after the main frame commits.
    if (event.isMainFrame && !event.isSameDocument)
      bridge.removeWindow(contents);
  });
  contents.on("did-navigate", registerDocument);
  contents.on("render-process-gone", () => bridge.removeWindow(contents));
  contents.once("destroyed", () => bridge.removeWindow(contents));
}

function createWindow(bridge: WorkbenchBridge, entryURL: string): void {
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1000,
    minHeight: 700,
    title: applicationName,
    show: !testHidden,
    webPreferences: {
      preload: join(__dirname, "../preload/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });
  lockWindow(window, bridge);
  if (testUserData !== undefined && isAbsolute(testUserData)) {
    // testUserData is parsed only for unpackaged NODE_ENV=test launches.
    // Bind this lookup to the specific window we just created. Reopening
    // replaces the closure, and a retained reference to an old window
    // remains ineligible. Nothing is registered on the renderer's IPC.
    const contents = window.webContents;
    Object.defineProperty(app, "matchCatalogRoot", {
      configurable: true,
      value(viewId: unknown, source: unknown, expectedUuid: unknown) {
        return window.isDestroyed() || contents.isDestroyed()
          ? { matched: false, count: 0 }
          : bridge.matchCatalogRootForTest(
              contents,
              viewId,
              source,
              expectedUuid,
            );
      },
    });
  }
  void window.loadURL(entryURL).catch(() => {
    if (!window.isDestroyed())
      dialog.showErrorBox(
        applicationName,
        "无法打开工作台界面。请完整重启应用。",
      );
  });
}

/** Main-only construct marker read by the test runner (never over IPC). */
interface ConstructMarker {
  kind: "off" | "synthetic" | "g3-candidate" | "production";
  /** G3: the sample hash main bound (equals the runner's). */
  specSha256?: string;
  /** Enabled test constructs: this launch's id. */
  launchId?: string;
  /** Synthetic: live journal health (lines written, writes failed). */
  journal?: () => { written: number; failed: number };
}

/**
 * Build the launch's single Codex client and, only for an enabled construct,
 * its adapter. planCodexConstruct runs the shared per-run test gate first and
 * returns "off" on any doubt (fixture, helper, sample, run record or work
 * root), which leaves the disabled client and no adapter: fail closed, never
 * a weaker construct.
 */
async function createCodexCatalog(userData: string): Promise<{
  client: CodexCatalogClient;
  adapter?: CodexCatalogSourceAdapter;
  construct: ConstructMarker;
}> {
  const clientVersion = app.getVersion();
  const workRoot = join(userData, "codex-catalog");
  const disabled = () => ({
    client: new CodexCatalogClient({ enabled: false, clientVersion, workRoot }),
    construct: { kind: "off" as const },
  });
  // The client re-checks owner and 0700 before every launch.
  const prepareWorkRoot = () =>
    mkdir(workRoot, { mode: 0o700 }).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code === "EEXIST",
    );
  const plan = await planCodexConstruct(codexMode, {
    actualUserData: userData,
    // Only the unpackaged checkout has this file; its bytes are pinned.
    helperPath: join(
      __dirname,
      "../../tests/fixtures/fake-codex-catalog-helper.mjs",
    ),
  });
  if (plan.kind === "synthetic") {
    if (!(await prepareWorkRoot())) return disabled();
    const synthetic = createSyntheticCodexConstruct(plan, {
      clientVersion,
      workRoot,
    });
    const client = new CodexCatalogClient(synthetic.options);
    return {
      client,
      adapter: createCodexSourceAdapter(client),
      construct: {
        kind: "synthetic",
        launchId: plan.launchId,
        journal: synthetic.journal,
      },
    };
  }
  if (plan.kind === "g3-candidate") {
    // Real pinned component, default profile and unchanged identity gate,
    // restricted to the sample's single project; consent stays native.
    if (!(await prepareWorkRoot())) return disabled();
    const client = new CodexCatalogClient({
      enabled: true,
      clientVersion,
      workRoot,
    });
    return {
      client,
      adapter: restrictCodexAdapterToProject(
        createCodexSourceAdapter(client),
        plan.bound.spec.projectPath,
      ),
      construct: {
        kind: "g3-candidate",
        specSha256: plan.bound.sha256,
        launchId: plan.launchId,
      },
    };
  }
  if (!realProfileApproved || !(await prepareWorkRoot())) return disabled();
  const client = new CodexCatalogClient({
    enabled: true,
    clientVersion,
    workRoot,
  });
  return {
    client,
    adapter: createCodexSourceAdapter(client),
    construct: { kind: "production" },
  };
}

async function start(): Promise<void> {
  const userData = app.getPath("userData");
  await mkdir(userData, { recursive: true, mode: 0o700 });
  if (shuttingDown) return;
  const codex = await createCodexCatalog(userData);
  codexCatalog = codex.client;
  if (shuttingDown) return;
  if (testUserData !== undefined) {
    // Main-only, read through the test runner's main evaluation (never IPC):
    // which construct was actually built and, for G3, the bound sample hash.
    Object.defineProperty(app, "codexCatalogConstructForTest", {
      configurable: true,
      value: Object.freeze({ ...codex.construct }),
    });
    console.info("[workbench] codex catalog", codex.construct.kind);
  }

  // Resolve both the trusted IPC origin and resource policy once from
  // the same publication. A later build cannot retarget a live app.
  const publication = useDevServer
    ? {
        entryURL: devURL,
        allows: async (input: string) => {
          try {
            return new URL(input).origin === new URL(devURL).origin;
          } catch {
            return false;
          }
        },
      }
    : await loadRendererResources(
        rendererRoot,
        join(__dirname, "../renderer-manifest.json"),
      );
  if (shuttingDown) return;

  const rendererSession = session.defaultSession;
  rendererSession.setPermissionRequestHandler(
    (_contents, _permission, respond) => respond(false),
  );
  rendererSession.setPermissionCheckHandler(() => false);
  rendererSession.on("will-download", (event) => event.preventDefault());
  rendererSession.webRequest.onBeforeRequest((request, respond) => {
    void publication
      .allows(request.url)
      .then((approved) => respond({ cancel: !approved }));
  });

  const worker = utilityProcess.fork(
    join(__dirname, "../coordinator/worker.cjs"),
    [
      join(userData, "workbench.sqlite3"),
      join(__dirname, "../native/electron/better_sqlite3.node"),
    ],
    { serviceName: "Agent Workbench local coordinator" },
  );
  coordinator = new CoordinatorClient(worker);
  void coordinator.ready().then((ready) => {
    if (!ready.ok)
      console.warn("[workbench]", ready.error.code, ready.error.reason ?? "");
    // Safe technical metadata only for isolated app launch verification.
    if (testMode && ready.ok)
      console.info("[workbench] utility", JSON.stringify(ready.value));
  });

  const bridge = new WorkbenchBridge(
    coordinator,
    new DirectoryLeases(),
    publication.entryURL,
    {
      sourceAdapter:
        process.platform === "darwin"
          ? createClaudeSourceAdapter(claudeCatalog)
          : undefined,
      codexAdapter: process.platform === "darwin" ? codex.adapter : undefined,
    },
  );
  // A reader lost while idle clears only the grant of that exact session.
  codexCatalog.setSessionLostListener((readSession, reason) =>
    bridge.invalidateCodexSession(readSession, reason),
  );
  sealCatalog = () => bridge.stopCatalog();
  coordinator.onUnavailable(() => bridge.stopCatalog());
  for (const method of methods) {
    ipcMain.handle(`workbench:${method}`, (event, ...args: unknown[]) =>
      bridge.invoke(method, event, ...args),
    );
  }
  // Both native activation and a second command-line launch reuse this
  // publication, bridge and utility. During startup, the first call below
  // covers requests arriving before these dependencies are ready.
  let restoring: { window: BrowserWindow; cancel: () => void } | undefined;
  const openWorkbench = () => {
    if (shuttingDown) return;
    const [window] = BrowserWindow.getAllWindows();
    if (!window) {
      createWindow(bridge, publication.entryURL);
      return;
    }
    if (restoring?.window === window) return;
    if (window.isMinimized()) {
      // On macOS restore starts an AppKit transition. Wait for its completion:
      // focus ignores invisible windows, while show orders the restored window
      // to the front and makes it key.
      const cancel = () => {
        window.removeListener("restore", presentRestored);
        window.removeListener("closed", cancel);
        if (restoring?.window === window) restoring = undefined;
      };
      const presentRestored = () => {
        try {
          if (!shuttingDown && !testHidden && !window.isDestroyed())
            window.show();
        } finally {
          cancel();
        }
      };
      restoring = { window, cancel };
      window.once("restore", presentRestored);
      window.once("closed", cancel);
      window.restore();
      return;
    }
    if (!testHidden) window.focus();
  };
  app.on("activate", openWorkbench);
  app.on("second-instance", openWorkbench);
  app.once("before-quit", () => {
    // A failed utility shutdown still leaves command admission closed.
    // Retrying Quit may drain that utility, but cannot reopen a workbench.
    restoring?.cancel();
    app.removeListener("activate", openWorkbench);
    app.removeListener("second-instance", openWorkbench);
  });
  openWorkbench();
}

configureStorage();
app.enableSandbox();
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    // Close document/owner admission synchronously before waiting on either
    // process. Retrying Quit may reclaim the same handle, never reopen the app.
    shuttingDown = true;
    sealCatalog?.();
    if (shutdownComplete || !coordinator) return;
    event.preventDefault();
    if (closingUtilities) return;
    closingUtilities = true;
    void closeOwnedCatalogProcesses(
      coordinator,
      claudeCatalog,
      codexCatalog ?? { close: async () => ({ exitObserved: true }) },
    ).then(({ exitObserved }) => {
      closingUtilities = false;
      if (exitObserved) {
        shutdownComplete = true;
        app.quit();
      } else {
        console.warn(
          "[workbench] SERVICE_UNAVAILABLE utility-exit-unconfirmed",
        );
        dialog.showErrorBox(
          applicationName,
          "尚未确认工作台自有进程均已退出。工作台保持停用，请再次退出应用以重试，完整退出后再重新打开。",
        );
      }
    });
  });
  void app
    .whenReady()
    .then(start)
    .catch(() => {
      console.warn("[workbench] SERVICE_UNAVAILABLE");
      dialog.showErrorBox(
        applicationName,
        "无法启动本地工作台。请检查应用是否完整安装。",
      );
      app.quit();
    });
}
