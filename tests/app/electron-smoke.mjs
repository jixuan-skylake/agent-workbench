/**
 * Author smoke for the built Electron application, using only an isolated
 * userData tree and synthetic records. The native-dialog answer is stubbed
 * solely to drive the public API. This script is not a product UI acceptance test.
 */
/* global window, document, process, setTimeout, clearTimeout */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import electronPath from "electron";
import { _electron as electron } from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const area = await mkdtemp(join(tmpdir(), "workbench-electron-smoke-"));
const userData = join(area, "normal");
const selected = join(area, "project");
const binding = join(root, "dist/native/electron/better_sqlite3.node");
const checks = [];
let running;

function check(name) {
  checks.push(name);
  console.log(`PASS ${name}`);
}

async function launch(directory) {
  await mkdir(directory, { recursive: true });
  running = await electron.launch({
    executablePath: electronPath,
    args: [root, `--workbench-test-user-data=${directory}`],
    chromiumSandbox: true,
    cwd: root,
    env: { ...process.env, NODE_ENV: "test" },
    timeout: 20_000,
  });
  const page = await running.firstWindow({ timeout: 10_000 });
  await page.waitForLoadState("domcontentloaded");
  return page;
}

async function exit() {
  if (running) {
    await running.close();
    running = undefined;
  }
}

async function checkBadLedger(directory, reason, prepare) {
  await mkdir(directory);
  const path = join(directory, "workbench.sqlite3");
  await prepare(path);
  const original = await readFile(path);
  const page = await launch(directory);
  const result = await page.evaluate(() => window.workbench.listProjects());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "STORAGE_ERROR");
  assert.equal(result.error.reason, reason);
  await page.waitForFunction(
    (message) =>
      document.querySelector('[role="status"]').textContent === message,
    result.error.message,
  );
  await exit();
  assert.deepEqual(await readFile(path), original);
  check(
    `startup reason ${reason}, explicit window error and original bytes preserved`,
  );
}

try {
  await mkdir(selected);
  const page = await launch(userData);
  const windowOptions = await running.evaluate(({ BrowserWindow, app }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const {
      contextIsolation,
      nodeIntegration,
      sandbox,
      webSecurity,
      webviewTag,
      nodeIntegrationInWorker,
      nodeIntegrationInSubFrames,
      allowRunningInsecureContent,
    } = window.webContents.getLastWebPreferences();
    return {
      options: {
        contextIsolation,
        nodeIntegration,
        sandbox,
        webSecurity,
        webviewTag,
        nodeIntegrationInWorker,
        nodeIntegrationInSubFrames,
        allowRunningInsecureContent,
      },
      userData: app.getPath("userData"),
      bypass:
        process.argv.includes("--no-sandbox") ||
        app.commandLine.hasSwitch("no-sandbox"),
      main: {
        arch: process.arch,
        electron: process.versions.electron,
        node: process.versions.node,
        modules: process.versions.modules,
        napi: process.versions.napi,
      },
    };
  });
  assert.equal(windowOptions.userData, userData);
  assert.equal(windowOptions.bypass, false);
  assert.deepEqual(windowOptions.options, {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webSecurity: true,
    webviewTag: false,
    nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false,
    allowRunningInsecureContent: false,
  });
  assert.equal(windowOptions.main.electron, "45.5.0");
  const surface = await page.evaluate(() => ({
    methods: Object.keys(window.workbench).sort(),
    types: {
      require: typeof window.require,
      process: typeof window.process,
      ipcRenderer: typeof window.ipcRenderer,
    },
    popupDenied: window.open("about:blank") === null,
  }));
  assert.deepEqual(surface, {
    methods: [
      "addMember",
      "chooseDirectory",
      "createProject",
      "getProject",
      "listConnections",
      "listEvents",
      "listProjects",
      "registerConnection",
    ],
    types: {
      require: "undefined",
      process: "undefined",
      ipcRenderer: "undefined",
    },
    popupDenied: true,
  });
  check("sandboxed Electron window exposes the exact eight browser commands");
  const invalid = await page.evaluate(async () => {
    const extra = await window.workbench.listProjects({
      path: "/synthetic/path",
    });
    const uncloneable = await Promise.resolve()
      .then(() => window.workbench.registerConnection({ name: () => "" }))
      .catch((error) => ({ rejected: error.message }));
    return { extra, uncloneable };
  });
  for (const result of Object.values(invalid)) {
    assert.deepEqual(
      { ok: result.ok, code: result.error?.code },
      { ok: false, code: "VALIDATION_ERROR" },
      JSON.stringify(result),
    );
  }
  check(
    "the actual preload rejects extra arguments and non-cloneable inputs safely",
  );
  const outsideAsset = join(area, "outside.svg");
  await writeFile(
    outsideAsset,
    '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="3"/>',
  );
  assert.equal(
    await page.evaluate(
      (url) =>
        new Promise((resolve) => {
          const image = new window.Image();
          image.onload = () => resolve(true);
          image.onerror = () => resolve(false);
          image.src = url;
        }),
      pathToFileURL(outsideAsset).href,
    ),
    false,
  );
  check(
    "the renderer cannot load a synthetic local file outside the packaged asset tree",
  );

  const empty = await page.evaluate(async () => [
    await window.workbench.listProjects(),
    await window.workbench.listConnections(),
  ]);
  assert.deepEqual(empty, [
    { ok: true, value: [] },
    { ok: true, value: [] },
  ]);
  const metrics = await running.evaluate(({ app }) =>
    app.getAppMetrics().map(({ type, name }) => ({ type, name })),
  );
  assert.ok(
    metrics.some(
      ({ type, name }) =>
        type === "Utility" && name === "Agent Workbench local coordinator",
    ),
  );
  await page.waitForFunction(
    () => document.querySelector('[role="status"]').textContent === "",
  );
  check(
    "production utilityProcess returns an empty SQLite ledger and visible shell finishes startup",
  );

  const registration = await page.evaluate(
    (input) => window.workbench.registerConnection(input),
    {
      requestId: randomUUID(),
      name: "合成连接",
      provider: "codex",
    },
  );
  assert.equal(registration.ok, true);
  const connection = registration.value;
  assert.equal(connection.status, "unverified");

  await running.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [filePath],
    });
  }, selected);
  const choice = await page.evaluate(() => window.workbench.chooseDirectory());
  assert.equal(choice.ok, true);
  assert.equal(choice.value.displayPath, selected);
  const staleInput = {
    requestId: randomUUID(),
    name: "合成项目",
    directoryToken: choice.value.token,
    members: [
      { connectionId: connection.id, name: "协调者", role: "coordinator" },
    ],
  };
  await page.reload({ waitUntil: "domcontentloaded" });
  const stale = await page.evaluate(
    (input) => window.workbench.createProject(input),
    staleInput,
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, "FORBIDDEN");
  check(
    "real Electron reload invalidates the previous document's directory token",
  );

  const current = await page.evaluate(() => window.workbench.chooseDirectory());
  assert.equal(current.ok, true);
  const input = { ...staleInput, directoryToken: current.value.token };
  const created = await page.evaluate(
    (data) => window.workbench.createProject(data),
    input,
  );
  assert.equal(created.ok, true);
  assert.equal(created.value.directoryStatus, "available");

  const duplicate = await page.evaluate(
    (data) => window.workbench.createProject(data),
    input,
  );
  assert.deepEqual(duplicate, created);
  const events = await page.evaluate(
    (projectId) => window.workbench.listEvents({ projectId, afterSeq: 0 }),
    created.value.project.id,
  );
  assert.equal(events.ok, true);
  assert.deepEqual(
    events.value.map(({ type }) => type),
    ["project.created"],
  );
  check(
    "production utility performs durable writes and returns one create receipt/event",
  );

  // Query the same compiled utility's private handshake in a second isolated
  // scratch database so the utility's runtime is measured independently of main.
  const runtime = await running.evaluate(
    ({ utilityProcess }, paths) =>
      new Promise((resolve, reject) => {
        const worker = utilityProcess.fork(
          paths.worker,
          [paths.db, paths.binding],
          { serviceName: "Workbench ABI verification" },
        );
        const timeout = setTimeout(() => {
          worker.kill();
          reject(new Error("ABI worker did not complete its handshake"));
        }, 5000);
        let metadata;
        worker.on("message", ({ id, result }) => {
          if (id === "ready" && result.ok) {
            metadata = result.value;
            worker.postMessage({
              id: "smoke-close",
              method: "close",
              args: [],
            });
          } else if (id === "smoke-close" && result.ok) {
            clearTimeout(timeout);
            worker.kill();
            resolve(metadata);
          } else {
            clearTimeout(timeout);
            worker.kill();
            reject(new Error(`ABI worker returned ${result.error?.code}`));
          }
        });
      }),
    {
      worker: join(root, "dist/coordinator/worker.cjs"),
      db: join(area, "abi.sqlite3"),
      binding,
    },
  );
  assert.deepEqual(runtime, windowOptions.main);
  const sha256 = createHash("sha256")
    .update(await readFile(binding))
    .digest("hex");
  console.log(JSON.stringify({ utility: runtime, bindingSHA256: sha256 }));
  check(
    "actual utility runtime and explicit Electron native binding identified",
  );

  await exit();
  await rename(selected, join(area, "moved-project"));
  const restored = await launch(userData);
  const replay = await restored.evaluate(
    (data) => window.workbench.createProject(data),
    input,
  );
  assert.deepEqual(replay, {
    ...created,
    value: { ...created.value, directoryStatus: "unavailable" },
  });
  assert.deepEqual(
    await restored.evaluate(() => window.workbench.listProjects()),
    {
      ok: true,
      value: [created.value.project],
    },
  );
  await exit();
  check(
    "application restart preserves ledger and receipt while directory status updates",
  );

  await checkBadLedger(join(area, "future"), "schema-newer", async (path) => {
    await copyFile(join(userData, "workbench.sqlite3"), path);
    const db = new Database(path);
    db.pragma("user_version = 99");
    db.close();
  });
  await checkBadLedger(join(area, "foreign"), "unknown-schema", (path) => {
    const db = new Database(path);
    db.exec("CREATE TABLE foreign_record (value TEXT)");
    db.close();
  });
  await checkBadLedger(join(area, "corrupt"), "corrupt", (path) =>
    writeFile(path, Buffer.alloc(600, 0x5a)),
  );
  console.log(`Verified ${checks.length} Electron smoke stages.`);
} finally {
  await exit();
  await rm(area, { recursive: true, force: true });
}
