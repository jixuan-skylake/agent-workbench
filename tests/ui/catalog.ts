/** Public layout and keyboard checks against the built, hidden Electron app. */
import assert from "node:assert/strict";
import { mkdir, realpath, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import {
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "playwright";

export async function publicCatalogPreservesCoordinator(
  page: Page,
  app: ElectronApplication,
  evidence: string,
  recipient: string,
) {
  const views = page.getByRole("navigation", { name: "项目视图" });
  const main = views.getByRole("button", { name: "主会话", exact: true });
  const directory = views.getByRole("button", { name: "会话", exact: true });
  const catalog = page.getByRole("region", { name: "会话目录", exact: true });
  const composer = page.getByLabel(recipient, { exact: true });
  const project = page.getByRole("heading", { level: 1, name: "合成项目" });

  const focusIs = (locator: typeof directory) =>
    locator.evaluate((node) => document.activeElement === node);
  const enterWithKeyboard = async () => {
    await main.focus();
    await page.keyboard.press("Tab");
    assert.equal(await focusIs(directory), true);
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focusIs(main), true);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await catalog.waitFor();
    assert.equal(await focusIs(directory), true);
    assert.equal(await directory.getAttribute("aria-pressed"), "true");
  };

  await enterWithKeyboard();
  const names = ["Claude Code", "Codex", "DSH Desktop", "Kimi Work"];
  for (const name of names) {
    const source = catalog.getByRole("listitem").filter({
      has: page.getByRole("heading", { level: 3, name, exact: true }),
    });
    await source.getByRole("status").waitFor();
    const status =
      name === "Claude Code" && process.platform === "darwin"
        ? "尚未允许读取"
        : name === "Codex"
          ? "此版本默认关闭 Codex 读取"
          : "读取入口尚未接入";
    assert.equal(await source.getByRole("status").innerText(), status);
  }
  assert.equal(
    await catalog.getByRole("button", { name: "允许读取根会话" }).count(),
    process.platform === "darwin" ? 1 : 0,
  );
  assert.equal(
    await catalog.getByRole("list", { name: "已加载的根会话" }).count(),
    0,
  );
  assert.equal(await composer.isDisabled(), true);
  assert.equal(await project.isVisible(), true);

  // The public fixture owns both the userData and project as siblings. Verify
  // the registered path before temporarily removing only this test folder.
  const userData = await app.evaluate(({ app }) => app.getPath("userData"));
  const fixtureFolder = await realpath(
    join(userData, "..", "synthetic-project"),
  );
  assert.equal(await page.getByText(fixtureFolder, { exact: true }).count(), 1);
  const movedFolder = fixtureFolder + "-r1-moved";
  await main.click();
  await catalog.waitFor({ state: "hidden" });
  await rename(fixtureFolder, movedFolder);
  try {
    await directory.click();
    const alert = catalog.getByRole("alert");
    await alert.waitFor();
    assert.equal(
      await alert.innerText(),
      "项目文件夹不可用，无法打开会话目录。",
    );
    assert.equal(await catalog.getByRole("heading", { level: 3 }).count(), 0);
  } finally {
    await rename(movedFolder, fixtureFolder);
  }
  await main.click();
  await catalog.waitFor({ state: "hidden" });
  await enterWithKeyboard();

  const session = await page.context().newCDPSession(page);
  async function setZoom(factor: number) {
    // Affect only the disposable test window. Capture that it stayed hidden.
    const state = await app.evaluate(({ BrowserWindow }, zoom) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.webContents.setZoomFactor(zoom);
      return {
        zoom: window.webContents.getZoomFactor(),
        visible: window.isVisible(),
      };
    }, factor);
    assert.deepEqual(state, { zoom: factor, visible: false });
  }
  try {
    for (const { width, height } of [
      { width: 1440, height: 960 },
      { width: 1000, height: 700 },
    ]) {
      await setZoom(1);
      await session.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      for (const zoom of [1, 2]) {
        await setZoom(zoom);
        await page.waitForFunction(
          ({ width, height, zoom }) =>
            Math.abs(window.innerWidth * zoom - width) <= 2 &&
            Math.abs(window.innerHeight * zoom - height) <= 2,
          { width, height, zoom },
        );
        await main.click();
        await catalog.waitFor({ state: "hidden" });
        await enterWithKeyboard();
        const lastSource = catalog.getByRole("heading", { name: "Kimi Work" });
        await lastSource.waitFor();
        if (zoom === 2) {
          await lastSource.scrollIntoViewIfNeeded();
          assert.equal(
            await lastSource.evaluate((node) => {
              const bounds = node.getBoundingClientRect();
              return bounds.top >= 0 && bounds.bottom <= window.innerHeight;
            }),
            true,
          );
        }
        const layout = await catalog.evaluate((section) => ({
          viewport: [window.innerWidth, window.innerHeight],
          documentWidth: document.documentElement.scrollWidth,
          sectionWidth: section.clientWidth,
          sectionScrollWidth: section.scrollWidth,
          inspectorWidth: document
            .querySelector(".inspector")
            ?.getBoundingClientRect().width,
        }));
        assert.ok(
          layout.documentWidth <= layout.viewport[0],
          JSON.stringify(layout),
        );
        assert.ok(
          layout.sectionScrollWidth <= layout.sectionWidth,
          JSON.stringify(layout),
        );
        assert.equal(
          layout.inspectorWidth,
          width === 1440 && zoom === 1 ? 304 : 0,
        );
        // Keep the source list at its natural document position. At high
        // zoom the unchanged composer stays reachable by vertical scrolling.
        const { data } = await session.send("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: false,
        });
        const png = Buffer.from(data, "base64");
        assert.equal(png.readUInt32BE(16), width);
        assert.equal(png.readUInt32BE(20), height);
        const stage = `catalog-${width}x${height}-${zoom * 100}`;
        await writeFile(join(evidence, `ui-${stage}.png`), png);
        await writeFile(
          join(evidence, `layout-${stage}.json`),
          JSON.stringify(layout, null, 2) + "\n",
        );
        await composer.scrollIntoViewIfNeeded();
        assert.equal(await composer.isDisabled(), true);
      }
    }
  } finally {
    try {
      await setZoom(1);
      await session.send("Emulation.clearDeviceMetricsOverride");
    } finally {
      await session.detach();
    }
  }

  await main.click();
  await catalog.waitFor({ state: "hidden" });
  assert.equal(await composer.isDisabled(), true);
  console.log(
    "PASS publicCatalogPreservesCoordinator: four honest source states, keyboard focus and 1440×960 / 1000×700 at 100% and 200%",
  );
}

/**
 * Run the shipped component against a synthetic source in a separate hidden
 * Electron entry. No fixtures, fake operators or toggles enter the app bundle.
 */
export async function verifyCatalogRendererRaces(
  repo: string,
  area: string,
  evidence: string,
  electronPath: string,
) {
  const appRoot = join(area, "catalog-fixture");
  const profile = join(area, "catalog-fixture-profile");
  await mkdir(appRoot);
  await mkdir(profile);
  await build({
    stdin: {
      sourcefile: "catalog-fixture.tsx",
      resolveDir: repo,
      loader: "tsx",
      contents: fixtureRenderer,
    },
    bundle: true,
    jsx: "automatic",
    outfile: join(appRoot, "renderer.js"),
  });
  await writeFile(join(appRoot, "package.json"), '{"main":"main.cjs"}');
  await writeFile(join(appRoot, "main.cjs"), fixtureMain);
  await writeFile(
    join(appRoot, "index.html"),
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="renderer.css"><div id="root"></div><script src="renderer.js" defer></script></html>',
  );
  const app = await electron.launch({
    executablePath: electronPath,
    args: [
      appRoot,
      `--workbench-test-user-data=${profile}`,
      "--workbench-test-hidden",
    ],
    cwd: appRoot,
    env: { NODE_ENV: "test" },
    chromiumSandbox: true,
    timeout: 20_000,
  });
  try {
    const page = await app.firstWindow({ timeout: 10_000 });
    page.setDefaultTimeout(5_000);
    const controls = {
      grant: page.getByRole("button", { name: "允许读取根会话", exact: true }),
      refresh: page.getByRole("button", { name: "刷新", exact: true }),
      more: page.getByRole("button", { name: "加载更多", exact: true }),
      revoke: page.getByRole("button", { name: "撤回读取权限", exact: true }),
    };
    const roots = page.getByRole("list", { name: "已加载的根会话" });
    const invoke = (
      mode:
        | "lock"
        | "hold"
        | "late-page"
        | "late-revoke"
        | "unlock"
        | "hold-grant"
        | "revoke-notice"
        | "late-grant"
        | "probe-revoked"
        | "hold-lock"
        | "capture-notice",
    ) =>
      page.evaluate((action) => {
        const fixture = window as Window & {
          fixtureControl?(action: string): unknown;
        };
        if (!fixture.fixtureControl)
          throw new Error("Missing isolated catalog fixture.");
        return fixture.fixtureControl(action);
      }, mode);
    async function showRoots() {
      await controls.grant.click();
      await controls.refresh.click();
      await roots.getByRole("button", { name: /a1111111/ }).waitFor();
    }

    await showRoots();
    await controls.more.click();
    const second = roots.getByRole("button", { name: /b2222222/ });
    await second.click();
    assert.equal(await second.getAttribute("aria-pressed"), "true");
    const filter = page.getByLabel("筛选已加载记录");
    await filter.selectOption("yes");
    await roots
      .getByRole("button", { name: /b2222222/ })
      .waitFor({ state: "hidden" });
    await filter.selectOption("all");
    await second.waitFor();
    await page.screenshot({
      path: join(evidence, "ui-catalog-synthetic-roots.png"),
    });
    await invoke("lock");
    const lock = page.getByText("采集已暂停。恢复后需要重新允许。", {
      exact: true,
    });
    await lock.waitFor();
    await roots.waitFor({ state: "hidden" });
    assert.equal(await page.getByText(/已加载.*唯一会话/).count(), 0);
    assert.equal(await controls.more.count(), 0);
    await invoke("unlock");
    await showRoots();

    await invoke("hold");
    await controls.more.click();
    await page.getByText("正在读取会话目录", { exact: true }).waitFor();
    await controls.revoke.click();
    await roots.waitFor({ state: "hidden" });
    await page.getByText("正在撤回读取权限", { exact: true }).waitFor();
    await invoke("late-page");
    await invoke("lock");
    await lock.waitFor();
    await invoke("late-revoke");
    assert.equal(await lock.isVisible(), true);
    assert.equal(await roots.count(), 0);
    await page.screenshot({
      path: join(evidence, "ui-catalog-synthetic-capture-locked.png"),
    });

    await page.getByRole("button", { name: "离开会话", exact: true }).click();
    await page
      .getByRole("region", { name: "会话目录" })
      .waitFor({ state: "hidden" });
    await page.getByRole("button", { name: "打开会话", exact: true }).click();
    // Fresh open receives a delayed high-revision notice from the previous
    // view and a lower-revision lock for its own ID before open settles.
    await lock.waitFor();
    await controls.grant.waitFor();
    assert.equal(await roots.count(), 0);
    assert.equal(await controls.refresh.count(), 0);
    await invoke("unlock");
    await showRoots();

    await controls.revoke.click();
    await invoke("late-revoke");
    await controls.grant.waitFor();
    await invoke("hold-grant");
    await controls.grant.click();
    const pendingGrant = page.getByText("等待授权确认", { exact: true });
    await pendingGrant.waitFor();
    await invoke("revoke-notice");
    await invoke("late-grant");
    await controls.refresh.waitFor();
    await controls.revoke.waitFor();
    await controls.refresh.click();
    await roots.getByRole("button", { name: /a1111111/ }).waitFor();
    await page.screenshot({
      path: join(evidence, "ui-catalog-r1-regranted.png"),
    });

    await controls.revoke.click();
    await roots.waitFor({ state: "hidden" });
    await invoke("late-revoke");
    await controls.grant.waitFor();
    const deniedRead = await invoke("probe-revoked");
    assert.deepEqual(deniedRead, {
      ok: false,
      error: { code: "FORBIDDEN", message: "合成授权已撤回" },
    });
    console.log(
      "PASS late duplicate revoke leaves fresh approval usable and subsequent revoke seals the source",
    );

    // The host generates the lock and releases it before accepting a new
    // grant. Its delayed lock DTO can still arrive while approval is pending.
    await invoke("hold-lock");
    await invoke("unlock");
    await invoke("hold-grant");
    await controls.grant.click();
    await pendingGrant.waitFor();
    await invoke("capture-notice");
    await lock.waitFor();
    assert.equal(await roots.count(), 0);
    await controls.revoke.waitFor();
    assert.equal(await controls.refresh.count(), 0);
    await invoke("late-grant");
    await controls.refresh.waitFor();
    await controls.revoke.waitFor();
    await controls.refresh.click();
    await roots.getByRole("button", { name: /a1111111/ }).waitFor();
    console.log(
      "PASS a delayed earlier lock clears the UI and the new valid approval still becomes usable",
    );
    console.log(
      "PASS synthetic renderer: paging/filtering, visible capture lock, immediate revoke, out-of-order replies, fresh authorization after reopen",
    );
  } finally {
    await app.close();
  }
}

const fixtureMain = `
const { app, BrowserWindow } = require("electron");
const { isAbsolute, join } = require("node:path");
const prefix = "--workbench-test-user-data=";
const profile = process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
if (process.env.NODE_ENV !== "test" || !profile || !isAbsolute(profile) ||
  !process.argv.includes("--workbench-test-hidden")) process.exit(1);
app.setPath("userData", profile);
app.enableSandbox();
app.on("window-all-closed", () => app.quit());
app.whenReady().then(() => {
  const window = new BrowserWindow({
    show: false,
    width: 1000,
    height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  return window.loadFile(join(__dirname, "index.html"));
});
`;

const fixtureRenderer = `
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { SessionCatalog } from "./src/renderer/components/SessionCatalog.tsx";
import "./src/renderer/styles.css";

const source = "claude-code";
const projectId = "d1111111-0000-4000-8000-111111111111";
const cursor = "e1111111-0000-4000-8000-111111111111";
const listeners = new Set();
let viewId, revision, sequence = 0, locked = false, hold = false;
let releasePage, releaseRevoke, releaseGrant, latestRevoke, latestLock;
let holdGrant = false, authorized = false;
const deniedRead = { ok: false, error: { code: "FORBIDDEN", message: "合成授权已撤回" } };
const success = (value) => ({ ok: true, value });
const state = (status, reason = null) => ({ source, status, reason, revision });
const api = {
  openCatalog: async ({n}) => {
    if (n <= sequence) throw new Error("fixture navigation must advance");
    sequence = n;
    const previousView = viewId;
    viewId = crypto.randomUUID();
    revision = 0;
    authorized = false;
    const opened = success({ viewId, sources: [state("ungranted")] });
    if (locked && previousView) {
      revision++;
      for (const listener of listeners) {
        listener({ viewId: previousView, source, state: { ...state("ungranted", "capture-locked"), revision: 900 } });
        listener({ viewId, source, state: state("ungranted", "capture-locked") });
      }
    }
    return opened;
  },
  closeCatalog: async ({n}) => {
    if (n <= sequence) throw new Error("fixture navigation must advance");
    sequence = n;
    authorized = false;
    return success(null);
  },
  grantCatalogSource: async () => {
    const approve = () => {
      revision++;
      authorized = !locked;
      return success({ granted: authorized, state: locked ? state("ungranted", "capture-locked") : state("idle") });
    };
    if (!holdGrant) return approve();
    holdGrant = false;
    return new Promise((resolve) => { releaseGrant = () => resolve(approve()); });
  },
  revokeCatalogSource: async () => {
    revision++;
    authorized = false;
    latestRevoke = state("ungranted");
    const result = success({ state: latestRevoke });
    return new Promise((resolve) => { releaseRevoke = () => resolve(result); });
  },
  readCatalog: async ({mode}) => {
    if (!authorized) return deniedRead;
    revision++;
    const first = mode === "refresh";
    const result = success({
      viewId,
      state: state("partial", "partial-coverage"),
      rows: [{
        key: first ? "synthetic-archived" : "synthetic-current",
        displayLabel: first ? "a1111111 · 1" : "b2222222 · 2",
        updatedAt: "2026-12-02T06:00:00.000Z",
        archived: first ? "yes" : "no",
      }],
      observedAt: "2026-12-02T12:00:00.000Z",
      continuation: first ? cursor : null,
      coverage: { pageRawCount: 1, pageExcludedCount: 0, pageDuplicateCount: 0,
        totalScannedPages: first ? 1 : 2, totalScannedRawRows: first ? 1 : 2, totalVisible: first ? 1 : 2 },
    });
    if (!hold) return result;
    hold = false;
    return new Promise((resolve) => { releasePage = () => resolve(result); });
  },
  onCatalogInvalidated: (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
window.fixtureControl = (action) => {
  if (action === "hold") hold = true;
  if (action === "lock" || action === "hold-lock") {
    locked = true;
    authorized = false;
    revision++;
    latestLock = { viewId, source, state: state("ungranted", "capture-locked") };
    if (action === "lock")
      for (const listener of listeners) listener(latestLock);
  }
  if (action === "capture-notice") {
    for (const listener of listeners) listener(latestLock);
  }
  if (action === "unlock") locked = false;
  if (action === "late-page") releasePage();
  if (action === "late-revoke") releaseRevoke();
  if (action === "hold-grant") holdGrant = true;
  if (action === "revoke-notice") {
    for (const listener of listeners) listener({ viewId, source, state: latestRevoke });
  }
  if (action === "late-grant") releaseGrant();
  if (action === "probe-revoked") return api.readCatalog({ viewId, source, mode: "refresh" });
};

function Fixture() {
  const [open, setOpen] = useState(true);
  const navigation = useRef(0);
  return <main style={{ margin: "24px 32px" }}>
    <button type="button" onClick={() => setOpen(!open)}>{open ? "离开会话" : "打开会话"}</button>
    {open && <SessionCatalog api={api} projectId={projectId} navigation={navigation} />}
  </main>;
}

createRoot(document.getElementById("root")).render(<Fixture />);
`;
