/**
 * Author smoke for the built Electron application, using only an isolated
 * userData tree and synthetic records. The native-dialog answer is stubbed
 * solely to drive the public API. This script is not a product UI acceptance test.
 */
/* global window, document, process, setTimeout, clearTimeout */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFile } from "node:child_process";
import console from "node:console";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { URL, fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import electronPath from "electron";
import { _electron as electron } from "playwright";
import { publishRendererResources } from "../../scripts/renderer-resources.mjs";
import {
  hasExited,
  identifyOwnedElectron,
  waitUntil,
} from "../ui/recovery.spec.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const area = await mkdtemp(join(tmpdir(), "workbench-electron-smoke-"));
const userData = join(area, "normal");
const selected = join(area, "project");
const binding = join(root, "dist/native/electron/better_sqlite3.node");
const runElectron = promisify(execFile);
const checks = [];
let running;

function check(name) {
  checks.push(name);
  console.log(`PASS ${name}`);
}

async function launch(directory, appRoot = root) {
  await mkdir(directory, { recursive: true });
  running = await electron.launch({
    executablePath: electronPath,
    args: [
      appRoot,
      `--workbench-test-user-data=${directory}`,
      "--workbench-test-hidden",
    ],
    chromiumSandbox: true,
    cwd: appRoot,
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

/** A complete parent install must not satisfy the child app's SDK guard. */
async function checkNoAncestorSdk() {
  const parent = join(area, "ancestor-sdk");
  const appRoot = join(parent, "app");
  await mkdir(join(appRoot, "scripts"), { recursive: true });
  await mkdir(join(appRoot, "src/catalog"), { recursive: true });
  await mkdir(join(appRoot, "node_modules"));
  await symlink(join(root, "node_modules"), join(parent, "node_modules"));
  for (const path of [
    "package-lock.json",
    "scripts/build-app.mjs",
    "scripts/renderer-resources.mjs",
    "src/catalog/claude-installation.ts",
  ]) {
    await copyFile(join(root, path), join(appRoot, path));
  }
  const manifest = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  // An independent later version guard prevents the RED candidate reaching
  // the actual build or downloading anything in this deliberately broken app.
  manifest.devDependencies.electron = "synthetic-mismatch";
  await writeFile(join(appRoot, "package.json"), JSON.stringify(manifest));
  await assert.rejects(
    runElectron(process.execPath, [join(appRoot, "scripts/build-app.mjs")], {
      cwd: appRoot,
      timeout: 15_000,
    }),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(
        error.stderr,
        /Installed Claude SDK differs from the verified catalog release/,
      );
      return true;
    },
  );
  check("the build refuses an SDK from an ancestor installation");
}

/**
 * The production main is loaded unchanged. A disposable launcher keeps its
 * BrowserWindow hidden and directs normal userData away from the real account.
 * The packaged case exercises Electron's packaged signal without creating or
 * claiming to verify a signed installer.
 */
async function noOracleOutsideIsolatedMain() {
  const fixture = join(area, "catalog-gates-app");
  await mkdir(fixture);
  await writeFile(join(fixture, "package.json"), '{"main":"main.cjs"}');
  await writeFile(
    join(fixture, "main.cjs"),
    `
      const Module = require("node:module");
      const electron = require("electron");
      const { app, BrowserWindow } = electron;
      app.setPath("userData", process.env.WORKBENCH_FIXTURE_FALLBACK);
      void app.dock?.hide();
      if (process.env.WORKBENCH_FIXTURE_PACKAGED === "yes")
        Object.defineProperty(app, "isPackaged", { value: true });
      const hidden = new Proxy(BrowserWindow, {
        construct(Target, [options]) {
          return new Target({ ...options, show: false });
        },
      });
      const entry = ${JSON.stringify(join(root, "dist/main/main.cjs"))};
      const load = Module._load;
      Module._load = function (id, parent, ...rest) {
        if (id === "electron" && parent?.filename === entry)
          return new Proxy(electron, {
            get(target, key) {
              return key === "BrowserWindow" ? hidden : Reflect.get(target, key);
            },
          });
        return load.call(this, id, parent, ...rest);
      };
      try {
        require(entry);
      } finally {
        Module._load = load;
      }
    `,
  );
  for (const [nodeEnv, explicitProfile, packaged] of [
    ["production", false, false],
    ["production", true, false],
    ["test", false, false],
    ["test", true, true],
  ]) {
    const base = await mkdtemp(join(area, "catalog-gate-"));
    const fallback = join(base, "fallback");
    const isolated = join(base, "explicit");
    await mkdir(fallback);
    await mkdir(isolated);
    running = await electron.launch({
      executablePath: electronPath,
      args: [
        fixture,
        ...(explicitProfile ? [`--workbench-test-user-data=${isolated}`] : []),
        "--workbench-test-hidden",
      ],
      chromiumSandbox: true,
      cwd: fixture,
      env: {
        HOME: base,
        NODE_ENV: nodeEnv,
        WORKBENCH_FIXTURE_FALLBACK: fallback,
        WORKBENCH_FIXTURE_PACKAGED: packaged ? "yes" : "no",
      },
      timeout: 20_000,
    });
    const page = await running.firstWindow({ timeout: 10_000 });
    await page.waitForFunction(
      () => document.getElementById("startup-status")?.textContent === "",
    );
    assert.deepEqual(
      await running.evaluate(({ app, BrowserWindow }) => ({
        packaged: app.isPackaged,
        visible: BrowserWindow.getAllWindows()[0].isVisible(),
        isolated:
          app.getPath("userData") !== process.env.WORKBENCH_FIXTURE_FALLBACK,
        present: "matchCatalogRoot" in app,
        type: typeof app.matchCatalogRoot,
      })),
      {
        packaged,
        visible: false,
        isolated: false,
        present: false,
        type: "undefined",
      },
    );
    await exit();
  }
  check(
    "noOracleOutsideIsolatedMain: app property is absent with any gate missing",
  );
}

/** A real same-profile command reaches this app through Electron's lock. */
async function relaunchPrimary({ minimized = false } = {}) {
  const profileArg = `--workbench-test-user-data=${userData}`;
  await running.evaluate(
    ({ app, BrowserWindow }, { profileArg, minimized }) => {
      const calls = [];
      const [window] = BrowserWindow.getAllWindows();
      if (window) {
        // Observe requests to present an existing window without changing the
        // real desktop or allowing the fixture to take keyboard focus.
        window.show = () => calls.push("show");
        window.focus = () => calls.push("focus");
      }
      if (minimized) {
        // AppKit can finish restoring long after the request returns. The
        // fixture delivers that completion separately without showing a window.
        window.isMinimized = () => true;
        window.restore = () => calls.push("restore");
        window.focus = () => calls.push("focus");
      }
      app.smokeRelaunch = new Promise((resolve) => {
        const timeout = setTimeout(() => resolve(null), 10_000);
        app.once("second-instance", (_event, argv) => {
          clearTimeout(timeout);
          resolve({
            onProfile: argv.includes(profileArg),
            windows: BrowserWindow.getAllWindows().map((window) => window.id),
            calls,
          });
        });
      });
    },
    { profileArg, minimized },
  );
  // Launch the same Electron entry as npm start. Only the synthetic profile
  // and hidden-window arguments differ from the public start command.
  const launch = runElectron(
    electronPath,
    [root, profileArg, "--workbench-test-hidden"],
    { cwd: root, env: { ...process.env, NODE_ENV: "test" }, timeout: 10_000 },
  );
  assert.ok(launch.child.pid);
  assert.notEqual(launch.child.pid, running.process().pid);
  await launch;
  assert.equal(launch.child.exitCode, 0);
  const received = await running.evaluate(({ app }) => app.smokeRelaunch);
  assert.equal(
    received?.onProfile,
    true,
    "primary missed the real second instance",
  );
  return received;
}

/** Close the only native window and relaunch without restarting its ledger. */
async function checkReopen(project) {
  const original = await identifyOwnedElectron(running, userData);
  const before = ledgerCounts();
  const closed = await running.evaluate(({ app, BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows();
    const ids = windows.map((window) => window.id);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => resolve(null), 5000);
      app.once("window-all-closed", () => {
        clearTimeout(timeout);
        resolve({ ids, remaining: BrowserWindow.getAllWindows().length });
      });
      windows[0].close();
    });
  });
  assert.ok(closed, "the sole window must emit window-all-closed");
  assert.equal(closed.ids.length, 1);
  assert.equal(closed.remaining, 0);
  assert.equal(hasExited(original.main), false);
  assert.equal(hasExited(original.worker), false);

  const reopened = await relaunchPrimary();
  assert.equal(
    reopened.windows.length,
    1,
    "same-profile command must reopen the last-closed window",
  );
  assert.notEqual(reopened.windows[0], closed.ids[0]);
  const page = await running.firstWindow({ timeout: 10_000 });
  await page
    .getByRole("button", { name: `打开项目 ${project.name}` })
    .waitFor({ timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.workbench.listProjects()), {
    ok: true,
    value: [project],
  });
  const repeated = await relaunchPrimary();
  assert.deepEqual(repeated.windows, reopened.windows);
  const minimized = await relaunchPrimary({ minimized: true });
  assert.deepEqual(minimized.windows, reopened.windows);
  assert.deepEqual(
    minimized.calls,
    ["restore"],
    "restoring asynchronously must not try to focus the window too early",
  );
  const completion = await running.evaluate(async ({ app, BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    const before = window.listenerCount("restore");
    window.isMinimized = () => false;
    window.emit("restore");
    const { calls } = await app.smokeRelaunch;
    return {
      before,
      after: window.listenerCount("restore"),
      visible: window.isVisible(),
      calls,
    };
  });
  assert.deepEqual(completion, {
    before: 1,
    after: 0,
    visible: false,
    calls: ["restore"],
  });
  assert.deepEqual(repeated.calls, []);
  const retained = await identifyOwnedElectron(running, userData);
  for (const role of ["main", "worker"]) {
    assert.equal(retained[role].pid, original[role].pid);
    assert.equal(retained[role].started, original[role].started);
  }
  assert.deepEqual(ledgerCounts(), before);
  await exit();
  await waitUntil(
    () => hasExited(original.main),
    "original Electron main did not exit",
  );
  await waitUntil(
    () => hasExited(original.worker),
    "original coordinator did not exit",
  );
  check(
    "same-profile command reopens one hidden window in the original main and utility; existing hidden windows remain hidden across deferred restore",
  );
}

/**
 * These helpers read counts from the smoke ledger only. Comparing every durable
 * table before and after a recovery request rules out hidden event or receipt writes.
 */
function ledgerCounts() {
  const db = new Database(join(userData, "workbench.sqlite3"), {
    readonly: true,
  });
  try {
    return [
      "connections",
      "projects",
      "project_members",
      "events",
      "command_receipts",
    ].map(
      (table) =>
        db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
    );
  } finally {
    db.close();
  }
}

const ask = (page, method, input, recovery = false) =>
  page.evaluate(
    ({ method, input, recovery }) =>
      recovery
        ? window.workbench[method](input, { recoveryOnly: true })
        : window.workbench[method](input),
    { method, input, recovery },
  );

async function checkMissingReceipt(page, method, input) {
  const counts = ledgerCounts();
  const result = await ask(page, method, input, true);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "NOT_FOUND");
  assert.equal(result.error.reason, "receipt-not-found");
  assert.deepEqual(ledgerCounts(), counts);
}

/** Trigger a real SQLite timeout on an owned ledger and inspect the worker log. */
async function checkRuntimeDiagnostic(page) {
  const pending = Promise.withResolvers();
  const diagnostic = /\[workbench\] (\{[^\n]+\})/;
  let lines = "";
  const stderr = running.process().stderr;
  const onData = (chunk) => {
    lines = (lines + chunk.toString()).slice(-4096);
    const match = lines.match(diagnostic);
    if (match) pending.resolve(match[1]);
  };
  stderr.on("data", onData);
  const secretFixture = "模拟内容勿写入诊断";
  const requestId = randomUUID();
  const lock = new Database(join(userData, "workbench.sqlite3"), {
    fileMustExist: true,
  });
  try {
    lock.exec("BEGIN IMMEDIATE");
    const result = await ask(page, "registerConnection", {
      requestId,
      name: secretFixture,
      provider: "codex",
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, "STORAGE_ERROR");
    const timer = setTimeout(
      () => pending.reject(new Error("Missing storage operation diagnostic")),
      1000,
    );
    try {
      const log = await pending.promise;
      assert.deepEqual(JSON.parse(log), {
        code: "STORAGE_ERROR",
        operation: "registerConnection",
        requestId,
      });
      assert.equal(
        log.includes(secretFixture) ||
          log.includes(userData) ||
          log.includes("SQLITE_BUSY"),
        false,
      );
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (lock.inTransaction) lock.exec("ROLLBACK");
    lock.close();
    stderr.off("data", onData);
  }
  check(
    "real database busy diagnostic emits the safe operation and request ID",
  );
}

/** Run the released single-page entry on a disposable, empty local profile.
 * Only the test wrapper observes process metadata, before importing any SDK.
 * Its three states (startup, candidate, exit) use the original utility handle.
 * Child/socket observations are samples, not continuous monitoring.
 */
async function checkClaudeUtility() {
  const profile = join(area, "empty-claude-profile");
  const project = join(area, "empty-claude-project");
  await mkdir(profile, { mode: 0o700 });
  await mkdir(project, { mode: 0o700 });
  const wrapper = join(area, "catalog-smoke.cjs");
  await writeFile(
    wrapper,
    `
    const keys = Object.keys(process.env);
    process.parentPort.postMessage({
      probe: true, pid: process.pid,
      sentinelPresent: Object.hasOwn(process.env, "WORKBENCH_CATALOG_SMOKE_SENTINEL"),
      langPresent: Object.hasOwn(process.env, "LANG"),
      configPresent: Object.hasOwn(process.env, "CLAUDE_CONFIG_DIR"),
      extraCount: keys.filter(key => key !== "LANG" && key !== "CLAUDE_CONFIG_DIR").length
    });
    require(process.argv[2]);
  `,
  );
  const entry = join(root, "dist/catalog/claude-worker.cjs");
  const id = randomUUID();
  const observation = await running.evaluate(
    async ({ utilityProcess }, args) => {
      const { entry, wrapper, id, profile, project, cwd } = args;
      const key = "WORKBENCH_CATALOG_SMOKE_SENTINEL";
      if (Object.hasOwn(process.env, key))
        throw Error("Test sentinel name is occupied");
      process.env[key] = "synthetic";
      const env = { LANG: "C", CLAUDE_CONFIG_DIR: profile };
      let child;
      try {
        child = utilityProcess.fork(wrapper, [entry], {
          cwd,
          env,
          stdio: "ignore",
        });
      } finally {
        delete process.env[key];
      }
      const start = Date.now();
      const samples = [];
      function sample(stage) {
        if (process.platform !== "darwin") return;
        const { spawnSync } = process.getBuiltinModule("node:child_process");
        const inspect = (command, argv) => {
          const result = spawnSync(command, argv, {
            timeout: 1500,
            encoding: "utf8",
          });
          if (result.status !== 0 && result.status !== 1)
            throw Error("Owned utility sample unavailable");
          return result.status === 0;
        };
        const pid = String(child.pid);
        samples.push({
          stage,
          elapsedMs: Date.now() - start,
          childObserved: inspect("/usr/bin/pgrep", ["-P", pid]),
          inetFdObserved: inspect("/usr/sbin/lsof", [
            "-nP",
            "-a",
            "-p",
            pid,
            "-i",
            "-Fp",
          ]),
        });
      }
      return new Promise((resolve, reject) => {
        let metadata,
          candidate,
          ackSent = false,
          stopping = false;
        const fail = () => {
          if (stopping) return;
          stopping = true;
          child.kill();
          reject(Error("Isolated Claude utility smoke failed"));
        };
        const timer = setTimeout(fail, 10000);
        child.once("error", fail);
        child.once("exit", (code) => {
          clearTimeout(timer);
          if (!stopping && metadata && candidate && ackSent && code === 0)
            resolve({
              metadata,
              candidate,
              ackSent,
              code,
              elapsedMs: Date.now() - start,
              samples,
            });
          else
            reject(
              Error("Isolated Claude utility exit unconfirmed or abnormal"),
            );
        });
        child.on("message", (frame) => {
          try {
            if (!metadata && frame?.probe === true && frame.pid === child.pid) {
              metadata = frame;
              sample("startup-after-request-posted");
              return;
            }
            if (
              !metadata ||
              candidate ||
              frame?.id !== id ||
              frame.ok !== true ||
              frame.rawCount !== 0 ||
              frame.excluded !== 0 ||
              !Array.isArray(frame.rows) ||
              frame.rows.length !== 0 ||
              Object.keys(frame).sort().join() !==
                "excluded,id,ok,rawCount,rows"
            )
              return fail();
            candidate = {
              rawCount: frame.rawCount,
              excluded: frame.excluded,
              rows: [],
            };
            sample("after-candidate-before-ack");
            child.postMessage({ id, finish: true });
            ackSent = true;
          } catch {
            fail();
          }
        });
        // Match production's initial post timing, independently of observing
        // the wrapper metadata. The parent does not wait for a ready frame.
        child.postMessage({ id, root: project, offset: 0, limit: 25 });
      });
    },
    {
      entry,
      wrapper,
      id,
      profile: await realpath(profile),
      project: await realpath(project),
      cwd: dirname(entry),
    },
  );
  assert.equal(observation.metadata.sentinelPresent, false);
  assert.equal(observation.metadata.langPresent, true);
  assert.equal(observation.metadata.configPresent, true);
  assert.equal(Number.isSafeInteger(observation.metadata.extraCount), true);
  assert.deepEqual(await readdir(profile), []);
  assert.deepEqual(await readdir(project), []);
  console.log(
    JSON.stringify({
      isolatedCatalog: observation,
      profileEntryCountAfter: 0,
      projectEntryCountAfter: 0,
    }),
  );
  check(
    "released Claude worker lists only the synthetic empty profile and exits after its completion ACK",
  );
}

/** Exercise v1 compatibility and v2 selection with real hidden windows in an isolated app. */
async function checkRendererManifest() {
  const appRoot = join(area, "resource-app");
  const dist = join(appRoot, "dist");
  const fixtureRoot = join(dist, "renderer");
  const manifestPath = join(dist, "renderer-manifest.json");
  for (const name of [
    "main",
    "coordinator",
    "catalog",
    "preload",
    "native/electron",
    "renderer",
  ]) {
    await mkdir(join(dist, name), { recursive: true });
  }
  for (const name of [
    "main/main.cjs",
    "coordinator/worker.cjs",
    "catalog/claude-worker.cjs",
    "preload/preload.cjs",
    "native/electron/better_sqlite3.node",
  ]) {
    await copyFile(join(root, "dist", name), join(dist, name));
  }
  await writeFile(
    join(appRoot, "package.json"),
    JSON.stringify({
      name: "workbench-resource-smoke",
      main: "dist/main/main.cjs",
    }),
  );
  await symlink(join(root, "node_modules"), join(appRoot, "node_modules"));

  const built = JSON.parse(
    await readFile(join(root, "dist", "renderer-manifest.json"), "utf8"),
  );
  assert.equal(built.version, 2);
  assert.ok(built.files.includes("index.html"));
  const appScript = built.files.find((file) =>
    /^assets\/[^/]+\.js$/.test(file),
  );
  assert.ok(appScript, "Vite bundle must be an approved resource");
  assert.ok(built.files.some((file) => /^assets\/[^/]+\.css$/.test(file)));
  const stage = join(area, "resource-stage");
  await mkdir(stage);
  for (const file of built.files) {
    const output = join(fixtureRoot, file);
    const staged = join(stage, file);
    await mkdir(dirname(output), { recursive: true });
    await mkdir(dirname(staged), { recursive: true });
    await copyFile(
      join(root, "dist", "renderer", built.generation, file),
      output,
    );
    await copyFile(output, staged);
  }
  // A legacy-only asset tests access while v1 is live and exclusion once v2
  // is adopted, separate from the real product bundle used to load both UIs.
  await writeFile(
    join(fixtureRoot, "legacy-only.js"),
    "globalThis.__legacyResource = true;",
  );
  const legacyManifest = JSON.stringify({
    version: 1,
    files: [...built.files, "legacy-only.js"],
  });
  await writeFile(manifestPath, legacyManifest);
  const unrelated = join(fixtureRoot, "z.js");
  await mkdir(unrelated);
  await writeFile(join(unrelated, "owner.txt"), "legacy unowned path");
  await writeFile(
    join(stage, "z.js"),
    "globalThis.__currentFixtureLoaded = true;",
  );

  await assert.rejects(
    publishRendererResources(stage, dist, {
      async beforeCommit({ generationRoot, pendingManifestPath }) {
        assert.equal(
          await readFile(join(generationRoot, "z.js"), "utf8"),
          "globalThis.__currentFixtureLoaded = true;",
        );
        await unlink(pendingManifestPath);
      },
    }),
    { code: "ENOENT" },
  );
  assert.equal(await readFile(manifestPath, "utf8"), legacyManifest);
  const legacy = await launch(join(area, "legacy-resource-ledger"), appRoot);
  const startupDone = (target) =>
    target.waitForFunction(
      () => document.getElementById("startup-status")?.textContent === "",
    );
  await startupDone(legacy);
  assert.equal(
    await realpath(fileURLToPath(legacy.url())),
    await realpath(join(fixtureRoot, "index.html")),
  );

  await publishRendererResources(stage, dist);
  const scriptLoaded = (target, url) =>
    target.evaluate(
      (src) =>
        new Promise((resolve) => {
          const script = document.createElement("script");
          script.onload = () => resolve(true);
          script.onerror = () => resolve(false);
          script.src = src;
          document.head.append(script);
        }),
      url,
    );
  // Use the actual document URL. macOS temporary paths may be exposed via a
  // symlink alias by Node, while Electron loads from their canonical location.
  assert.equal(
    await scriptLoaded(
      legacy,
      new URL("legacy-only.js?retained=1", legacy.url()).href,
    ),
    true,
  );
  await exit();
  check(
    "real Electron starts the intact v1 after a v2 commit failure and keeps its selected entry through adoption",
  );

  const deployed = JSON.parse(await readFile(manifestPath, "utf8"));
  const currentRoot = join(fixtureRoot, deployed.generation);
  const page = await launch(join(area, "resource-ledger"), appRoot);
  await startupDone(page);
  assert.equal(
    await realpath(fileURLToPath(page.url())),
    await realpath(join(currentRoot, "index.html")),
  );
  assert.equal(
    await scriptLoaded(page, new URL("z.js", page.url()).href),
    true,
  );
  assert.equal(
    await scriptLoaded(page, new URL("../legacy-only.js", page.url()).href),
    false,
  );

  const asset = join(currentRoot, appScript);
  const historical = join(currentRoot, "historical.js");
  const outside = join(area, "outside-status.js");
  await writeFile(outside, "globalThis.__outsideFixtureLoaded = true;");
  await writeFile(historical, "globalThis.__historicalFixtureLoaded = true;");
  assert.equal(
    await scriptLoaded(page, new URL("historical.js", page.url()).href),
    false,
  );
  // This approved filename still exists, but now points outside the live
  // generation. It must fail a fresh Electron request, not load from cache.
  await rename(asset, join(currentRoot, "original-fixture.js"));
  await symlink(outside, asset);
  assert.equal(
    await scriptLoaded(page, new URL(`${appScript}?fresh=1`, page.url()).href),
    false,
  );
  assert.equal(
    await readFile(historical, "utf8"),
    "globalThis.__historicalFixtureLoaded = true;",
  );
  assert.equal(
    await readFile(join(unrelated, "owner.txt"), "utf8"),
    "legacy unowned path",
  );
  await exit();
  check(
    "real Electron selects one v2 entry and resource set, and denies old assets and escaping links",
  );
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
      document.getElementById("startup-status")?.textContent === message,
    result.error.message,
  );
  await exit();
  assert.deepEqual(await readFile(path), original);
  check(
    `startup reason ${reason}, explicit window error and original bytes preserved`,
  );
}

try {
  await checkNoAncestorSdk();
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
      visible: window.isVisible(),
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
  assert.equal(windowOptions.visible, false);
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
      rendererOracle: typeof window.matchCatalogRoot,
      preloadOracle: typeof window.workbench.matchCatalogRoot,
    },
    popupDenied: window.open("about:blank") === null,
  }));
  assert.deepEqual(surface, {
    methods: [
      "addMember",
      "chooseDirectory",
      "closeCatalog",
      "createProject",
      "getProject",
      "grantCatalogSource",
      "listConnections",
      "listEvents",
      "listProjects",
      "onCatalogInvalidated",
      "openCatalog",
      "readCatalog",
      "registerConnection",
      "revokeCatalogSource",
    ],
    types: {
      require: "undefined",
      process: "undefined",
      ipcRenderer: "undefined",
      rendererOracle: "undefined",
      preloadOracle: "undefined",
    },
    popupDenied: true,
  });
  check(
    "sandboxed Electron window exposes the exact fourteen browser capabilities",
  );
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
    () => document.getElementById("startup-status")?.textContent === "",
  );
  check(
    "production utilityProcess returns an empty SQLite ledger and the hidden test window finishes startup",
  );

  await checkRuntimeDiagnostic(page);
  const registerInput = {
    requestId: randomUUID(),
    name: "合成连接",
    provider: "codex",
  };
  await checkMissingReceipt(page, "registerConnection", registerInput);
  const registration = await ask(page, "registerConnection", registerInput);
  assert.equal(registration.ok, true);
  const connection = registration.value;
  assert.equal(connection.status, "unverified");

  await running.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [filePath],
    });
  }, selected);
  if (process.getuid?.() !== 0) {
    await chmod(selected, 0o000);
    try {
      const denied = await page.evaluate(() =>
        window.workbench.chooseDirectory(),
      );
      assert.equal(denied.error.code, "DIRECTORY_UNAVAILABLE");
    } finally {
      await chmod(selected, 0o700);
    }
  }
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
  await checkMissingReceipt(page, "createProject", input);
  if (process.getuid?.() !== 0) {
    await chmod(selected, 0o000);
    try {
      const denied = await ask(page, "createProject", input);
      assert.equal(denied.error.code, "DIRECTORY_UNAVAILABLE");
    } finally {
      await chmod(selected, 0o700);
    }
  }
  const created = await page.evaluate(
    (data) => window.workbench.createProject(data),
    input,
  );
  assert.equal(created.ok, true);
  assert.equal(created.value.directoryStatus, "available");
  const catalog = await page.evaluate(async (projectId) => {
    let rejectedNonFunction = false;
    try {
      window.workbench.onCatalogInvalidated({});
    } catch {
      rejectedNonFunction = true;
    }
    const notices = [];
    window.smokeCatalogNotices = notices;
    const unsubscribe = window.workbench.onCatalogInvalidated(() =>
      notices.push(["unsubscribed"]),
    );
    const throwing = window.workbench.onCatalogInvalidated(() => {
      throw new Error("synthetic listener failure");
    });
    const active = window.workbench.onCatalogInvalidated((...args) =>
      notices.push(args),
    );
    window.smokeCatalogRelease = () => {
      throwing();
      active();
    };
    unsubscribe();
    unsubscribe();
    const opened = await window.workbench.openCatalog({ projectId, n: 1 });
    const invalid = await window.workbench.openCatalog({ projectId, n: 2 }, {});
    const wrongToken = await window.workbench.readCatalog({
      viewId: projectId,
      source: "claude-code",
      mode: "refresh",
    });
    const requestedNotice = await window.workbench.revokeCatalogSource({
      viewId: opened.value.viewId,
      source: "claude-code",
    });
    const privateSurface = [
      typeof window.ipcRenderer,
      typeof window.workbench.send,
    ];
    const closed = await window.workbench.closeCatalog({ n: 2 });
    return {
      opened,
      invalid,
      wrongToken,
      rejectedNonFunction,
      requestedNotice,
      privateSurface,
      closed,
      release: typeof active,
    };
  }, created.value.project.id);
  assert.equal(catalog.opened.ok, true);
  assert.equal(catalog.rejectedNonFunction, true);
  assert.equal(catalog.release, "function");
  assert.deepEqual(catalog.privateSurface, ["undefined", "undefined"]);
  assert.equal(catalog.invalid.error.code, "VALIDATION_ERROR");
  assert.equal(catalog.wrongToken.error.code, "FORBIDDEN");
  assert.equal(catalog.requestedNotice.ok, true);
  assert.deepEqual(
    catalog.opened.value.sources.map(({ source, status }) => [source, status]),
    [
      ["codex", "unavailable"],
      [
        "claude-code",
        process.platform === "darwin" ? "ungranted" : "unavailable",
      ],
      ["deepseek-harness-desktop", "unavailable"],
      ["kimi-work", "unavailable"],
    ],
  );
  assert.deepEqual(catalog.closed, { ok: true, value: null });
  // The isolated harness injects a malformed packet and one valid DTO at
  // the main-frame transport boundary. This tests the built preload wrapper
  // without providing any test-only RPC or turning on a vendor source.
  const validNotice = {
    viewId: catalog.opened.value.viewId,
    source: "claude-code",
    state: {
      source: "claude-code",
      status: "ungranted",
      reason: "capture-locked",
      revision: 8,
    },
  };
  await running.evaluate(({ BrowserWindow }, notice) => {
    const frame = BrowserWindow.getAllWindows()[0].webContents.mainFrame;
    frame.send("workbench:catalog-invalidated", { ...notice, sender: "extra" });
    frame.send("workbench:catalog-invalidated", notice);
  }, validNotice);
  await page.waitForFunction(() => window.smokeCatalogNotices.length > 0);
  const delivered = await page.evaluate(() => {
    window.smokeCatalogRelease();
    const result = window.smokeCatalogNotices;
    delete window.smokeCatalogNotices;
    delete window.smokeCatalogRelease;
    return result;
  });
  assert.deepEqual(delivered, [[validNotice]]);
  const beforeReload = await ask(page, "openCatalog", {
    projectId: created.value.project.id,
    n: 3,
  });
  assert.equal(beforeReload.ok, true);
  await page.reload();
  const staleView = await ask(page, "grantCatalogSource", {
    viewId: beforeReload.value.viewId,
    source: "claude-code",
  });
  assert.equal(staleView.error.code, "FORBIDDEN");
  const afterReload = await ask(page, "openCatalog", {
    projectId: created.value.project.id,
    n: 1,
  });
  assert.equal(afterReload.ok, true);
  assert.notEqual(afterReload.value.viewId, beforeReload.value.viewId);
  assert.deepEqual(afterReload.value.sources, beforeReload.value.sources);

  check(
    "built catalog IPC validates its envelope, projects source availability and preserves the sandbox",
  );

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

  const get = () =>
    ask(page, "getProject", { projectId: created.value.project.id });
  const recovered = () => ask(page, "createProject", input, true);
  if (process.getuid?.() !== 0) {
    await chmod(selected, 0o000);
    try {
      assert.equal((await get()).value.directoryStatus, "unavailable");
      assert.equal((await recovered()).value.directoryStatus, "unavailable");
    } finally {
      await chmod(selected, 0o700);
    }
    assert.equal((await get()).value.directoryStatus, "available");
    assert.equal((await recovered()).value.directoryStatus, "available");
    check(
      "real EACCES and restored permission agree for choice, submission and both snapshots",
    );
  }

  const other = await ask(page, "registerConnection", {
    requestId: randomUUID(),
    name: "合成测试角色",
    provider: "codex",
  });
  assert.equal(other.ok, true);
  const add = {
    requestId: randomUUID(),
    projectId: created.value.project.id,
    connectionId: other.value.id,
    name: "验证",
    role: "tester",
  };
  await checkMissingReceipt(page, "addMember", add);
  const added = await ask(page, "addMember", add);
  assert.equal(added.ok, true);
  const beforeRecovery = ledgerCounts();
  assert.deepEqual(
    await ask(page, "registerConnection", registerInput, true),
    registration,
  );
  assert.deepEqual(await recovered(), created);
  assert.deepEqual(await ask(page, "addMember", add, true), added);
  assert.equal(
    (await ask(page, "addMember", { ...add, name: "不同" }, true)).error.code,
    "CONFLICT",
  );
  assert.deepEqual(ledgerCounts(), beforeRecovery);
  check(
    "all three public recovery methods return committed receipts and never write on misses",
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
            worker.once("exit", () => {
              clearTimeout(timeout);
              resolve(metadata);
            });
            worker.kill();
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

  await checkClaudeUtility();
  if (process.platform === "darwin") await checkReopen(created.value.project);
  else await exit();
  await rename(selected, join(area, "moved-project"));
  const restored = await launch(userData);
  const replay = await restored.evaluate(
    (data) => window.workbench.createProject(data, { recoveryOnly: true }),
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

  await checkRendererManifest();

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
  await noOracleOutsideIsolatedMain();
  console.log(`Verified ${checks.length} Electron smoke stages.`);
} finally {
  await exit();
  await rm(area, { recursive: true, force: true });
}
