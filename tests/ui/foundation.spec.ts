/**
 * Product UI acceptance in the built, sandboxed Electron app. Every click
 * exercises the real bridge, utility and SQLite ledger. Only the system folder
 * dialog supplies a synthetic answer in this fixture.
 */
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "playwright";
import {
  publicCatalogPreservesCoordinator,
  verifyCatalogRendererRaces,
} from "./catalog.ts";
import { runReviewChecks, withMemberInspector } from "./foundation-review.ts";
import { runWorkerRecovery } from "./recovery.spec.ts";
import { assertNaturalWindowSize } from "./window-size.ts";

const electronPath: string = createRequire(import.meta.url)("electron");
const root = fileURLToPath(new URL("../../", import.meta.url));
const area = await mkdtemp(join(tmpdir(), "workbench-foundation-ui-"));
const profile = join(area, "profile");
const folder = join(area, "synthetic-project");
const evidenceRoot = resolve(root, ".local/task-3-evidence");
await mkdir(evidenceRoot, { recursive: true });
// Each invocation owns only its new directory. Prior review receipts and
// screenshots stay verifiable during independent reruns, including overlaps.
const evidence = await mkdtemp(join(evidenceRoot, "run-"));
console.log(`UI evidence: ${evidence}`);
let application: ElectronApplication | undefined;

async function launch(directory = profile): Promise<Page> {
  application = await electron.launch({
    executablePath: electronPath,
    args: [
      root,
      `--workbench-test-user-data=${directory}`,
      "--workbench-test-hidden",
    ],
    cwd: root,
    env: { ...process.env, NODE_ENV: "test" },
    chromiumSandbox: true,
    timeout: 20_000,
  });
  const page = await application.firstWindow({ timeout: 10_000 });
  page.setDefaultTimeout(5_000);
  await page.waitForLoadState("domcontentloaded");
  return page;
}

async function close(): Promise<void> {
  await application?.close();
  application = undefined;
}

async function register(
  page: Page,
  name: string,
  provider: string,
): Promise<void> {
  await page.getByRole("button", { name: "登记连接", exact: true }).click();
  await page.getByLabel("自定义连接名称（可选）", { exact: true }).fill(name);
  await page
    .getByLabel("渠道", { exact: true })
    .selectOption({ label: provider });
  await page.getByRole("button", { name: "保存连接", exact: true }).click();
  await page.getByText(name, { exact: true }).waitFor();
}

const pendingKey = "agent-workbench.pending-command";

async function browserJournal(page: Page) {
  // Chromium's own storage protocol is used only to preserve and re-seed a
  // crash fixture in this disposable profile. Product actions still use UI.
  const session = await page.context().newCDPSession(page);
  const { frameTree } = await session.send("Page.getFrameTree");
  const { storageKey } = await session.send("Storage.getStorageKeyForFrame", {
    frameId: frameTree.frame.id,
  });
  const storageId = { storageKey, isLocalStorage: true };
  await session.send("DOMStorage.enable");
  const additions: string[] = [];
  session.on("DOMStorage.domStorageItemAdded", ({ key, newValue }) => {
    if (key === pendingKey) additions.push(newValue);
  });
  return {
    additions,
    seed: (value: string) =>
      session.send("DOMStorage.setDOMStorageItem", {
        storageId,
        key: pendingKey,
        value,
      }),
    entries: async () =>
      (await session.send("DOMStorage.getDOMStorageItems", { storageId }))
        .entries,
    close: () => session.detach(),
  };
}

function counts() {
  const db = new Database(join(profile, "workbench.sqlite3"), {
    readonly: true,
    fileMustExist: true,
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
        (
          db.prepare(`SELECT count(*) AS count FROM ${table}`).get() as {
            count: number;
          }
        ).count,
    );
  } finally {
    db.close();
  }
}

async function frame(page: Page) {
  return page.evaluate(() => ({
    width: window.innerWidth,
    height: window.innerHeight,
    docWidth: document.documentElement.scrollWidth,
    docHeight: document.documentElement.scrollHeight,
    scroll: window.scrollY,
    shelf: document.querySelector(".side")?.getBoundingClientRect().width,
    inspector: document.querySelector(".inspector")?.getBoundingClientRect()
      .width,
  }));
}

async function recordLayout(
  page: Page,
  stage: string,
  emulate?: { width: number; height: number },
) {
  // Device metrics affect only the disposable renderer. Capture them via the
  // same session because a native window cannot expose an off-screen width.
  if (emulate) {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Emulation.setDeviceMetricsOverride", {
        ...emulate,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.waitForFunction(
        ({ width, height }) =>
          window.innerWidth === width && window.innerHeight === height,
        emulate,
      );
      const observed = await frame(page);
      assert.ok(observed.docWidth <= observed.width, JSON.stringify(observed));
      const { data } = await session.send("Page.captureScreenshot", {
        format: "png",
        captureBeyondViewport: false,
      });
      const png = Buffer.from(data, "base64");
      const screenshot = {
        width: png.readUInt32BE(16),
        height: png.readUInt32BE(20),
      };
      assert.deepEqual(screenshot, emulate);
      await writeFile(join(evidence, `ui-${stage}.png`), png);
      await writeFile(
        join(evidence, `layout-${stage}.json`),
        JSON.stringify({ ...observed, mode: "emulated", screenshot }, null, 2) +
          "\n",
      );
      return observed;
    } finally {
      try {
        await session.send("Emulation.clearDeviceMetricsOverride");
      } finally {
        await session.detach();
      }
    }
  }
  const observed = await frame(page);
  assert.ok(observed.docWidth <= observed.width, JSON.stringify(observed));
  // Playwright clips to CSS dimensions when Electron's native zoom scales
  // beyond the default device scale. Capture the actual WebContents surface.
  const encoded = await application!.evaluate(async ({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const image = await window.webContents.capturePage(undefined, {
      stayHidden: true,
    });
    return {
      png: image.toPNG().toString("base64"),
      actual: image.getSize(),
      visible: window.isVisible(),
    };
  });
  assert.equal(encoded.visible, false);
  assert.ok(
    encoded.actual.width >= observed.width &&
      encoded.actual.height >= observed.height,
  );
  await writeFile(
    join(evidence, `ui-${stage}.png`),
    Buffer.from(encoded.png, "base64"),
  );
  await writeFile(
    join(evidence, `layout-${stage}.json`),
    JSON.stringify({ ...observed, screenshot: encoded.actual }, null, 2) + "\n",
  );
  return observed;
}

const reviewScenarios = [
  "onboarding",
  "identity",
  "receipt-query",
  "project-read",
] as const;
const focusReview = reviewScenarios.find(
  (scenario) => scenario === process.argv[2],
);
const workerRecovery = process.argv[2] === "worker-recovery";
const reviewProfile = join(area, "review-profile");
async function review() {
  const folders: [string, string] = [
    join(area, "review-a"),
    join(area, "review-b"),
  ];
  for (const path of folders) await mkdir(path);
  const page = await launch(reviewProfile);
  try {
    await runReviewChecks({
      page,
      app: application!,
      profile: reviewProfile,
      folders,
      journal: browserJournal,
      scenario: focusReview,
    });
  } finally {
    await close();
  }
}
async function foundation() {
  await mkdir(folder);
  const page = await launch();
  await page.getByRole("heading", { name: "所有项目", exact: true }).waitFor();
  await page.getByText("还没有项目", { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, "ui-empty.png") });
  await page.getByRole("button", { name: "连接", exact: true }).click();
  await page.getByText("还没有连接", { exact: true }).waitFor();
  const journal = await browserJournal(page);
  await register(page, "Codex", "Codex");
  await register(page, "Claude Code", "Claude Code");
  assert.equal(
    journal.additions.length,
    2,
    "every actual write records one pending payload",
  );
  assert.equal(
    (await journal.entries()).some(([key]) => key === pendingKey),
    false,
  );
  assert.equal(
    await page.getByText("已登记 · 尚未连接", { exact: true }).count(),
    2,
  );
  await page.screenshot({ path: join(evidence, "ui-connections.png") });

  await application!.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [filePath],
    });
  }, folder);
  await page.getByRole("button", { name: "新建项目", exact: true }).click();
  await page.getByLabel("项目名称", { exact: true }).fill("合成项目");
  await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
  await page.getByText(folder, { exact: true }).waitFor();
  await page.getByRole("checkbox", { name: "加入 Codex", exact: true }).check();
  await page.getByLabel("Codex 显示名", { exact: true }).fill("Codex");
  await page.getByRole("button", { name: "创建项目", exact: true }).click();
  await page.getByText("请选择一位主 Agent。", { exact: true }).waitFor();
  assert.equal(
    await page.getByLabel("项目名称", { exact: true }).inputValue(),
    "合成项目",
  );
  await page.getByText(folder, { exact: true }).waitFor();
  await page
    .getByRole("checkbox", { name: "加入 Claude Code", exact: true })
    .check();
  await page
    .getByRole("radio", { name: "Claude Code 设为主 Agent", exact: true })
    .check();
  await page
    .getByRole("radio", { name: "Codex 设为主 Agent", exact: true })
    .check();
  assert.equal(
    await page
      .getByRole("radio", { name: "Claude Code 设为主 Agent", exact: true })
      .isChecked(),
    false,
  );
  await page
    .getByRole("checkbox", { name: "加入 Claude Code", exact: true })
    .uncheck();
  await page.screenshot({ path: join(evidence, "ui-create.png") });
  await page.getByRole("button", { name: "创建项目", exact: true }).click();
  await page.getByRole("heading", { name: "合成项目", exact: true }).waitFor();
  const target = page.getByLabel("发送给 Codex", { exact: true });
  assert.equal(await target.isDisabled(), true);
  assert.equal(
    await page.getByRole("button", { name: "发送", exact: true }).isDisabled(),
    true,
  );
  await page
    .getByText("主 Agent 的连接尚未验证，暂时无法发送消息。", { exact: true })
    .waitFor();
  const beforeCatalog = counts();
  await publicCatalogPreservesCoordinator(
    page,
    application!,
    evidence,
    "发送给 Codex",
  );
  assert.deepEqual(counts(), beforeCatalog);
  await page.screenshot({ path: join(evidence, "ui-project.png") });
  const natural = await recordLayout(page, "natural");
  const defaultSize = await application!.evaluate(
    ({ BrowserWindow, screen }) => {
      const window = BrowserWindow.getAllWindows()[0];
      const { workAreaSize } = screen.getDisplayMatching(window.getBounds());
      return {
        actual: window.getSize(),
        minimum: window.getMinimumSize(),
        content: window.getContentSize(),
        workAreaSize,
      };
    },
  );
  await writeFile(
    join(evidence, "native-window-size.json"),
    JSON.stringify(defaultSize, null, 2) + "\n",
  );
  assertNaturalWindowSize(defaultSize);
  // The fresh profile is at default zoom. Only the client area represents the
  // renderer viewport. The native outer size also includes the title bar.
  assert.deepEqual(defaultSize.content, [natural.width, natural.height]);
  // Check the real content width against the shipped 1179px collapse
  // breakpoint. The native frame's requested width is only an upper bound.
  assert.equal(natural.inspector, natural.width >= 1180 ? 304 : 0);
  assert.equal(natural.shelf, natural.width > 710 ? 224 : natural.width);
  const wide = await recordLayout(page, "emulated-wide", {
    width: 1440,
    height: 900,
  });
  assert.deepEqual([wide.shelf, wide.inspector], [224, 304]);
  const compact = await recordLayout(page, "emulated-compact", {
    width: 1000,
    height: 700,
  });
  assert.deepEqual([compact.shelf, compact.inspector], [224, 0]);
  await page.waitForFunction(
    ({ width, height }) =>
      window.innerWidth === width && window.innerHeight === height,
    { width: natural.width, height: natural.height },
  );

  const add = page.getByRole("button", { name: "添加成员", exact: true });
  await add.click();
  const sheet = page.getByRole("dialog", { name: "添加项目成员" });
  await sheet.waitFor();
  const closeSheet = sheet.getByRole("button", { name: "关闭", exact: true });
  assert.equal(
    await closeSheet.evaluate((node) => document.activeElement === node),
    true,
  );
  await page.keyboard.press("Shift+Tab");
  assert.equal(
    await sheet
      .getByRole("button", { name: "取消", exact: true })
      .evaluate((node) => document.activeElement === node),
    true,
  );
  await page.keyboard.press("Tab");
  assert.equal(
    await closeSheet.evaluate((node) => document.activeElement === node),
    true,
  );
  await page.keyboard.press("Escape");
  await sheet.waitFor({ state: "hidden" });
  assert.equal(
    await add.evaluate((node) => document.activeElement === node),
    true,
  );

  async function addMember(name: string, role: string): Promise<void> {
    await add.click();
    await sheet
      .getByLabel("选择连接", { exact: true })
      .selectOption({ label: "Claude Code" });
    await sheet.getByLabel("成员显示名", { exact: true }).fill(name);
    await sheet
      .getByLabel("成员职责", { exact: true })
      .selectOption({ label: role });
    if (name === "Claude Code")
      await page.screenshot({ path: join(evidence, "ui-member-sheet.png") });
    await sheet.getByRole("button", { name: "加入项目", exact: true }).click();
  }

  await addMember("Claude Code", "审查");
  await page.getByText("已加入项目 · 尚未派工", { exact: true }).waitFor();
  await page.screenshot({ path: join(evidence, "ui-member-added.png") });
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await withMemberInspector(page, async (inspector) => {
    await inspector.getByRole("button", { name: /Claude Code/ }).click();
    assert.equal(await target.isDisabled(), true);
  });
  await addMember("非常用名字", "测试");
  await page
    .getByText("已是项目成员，本次未修改姓名或职责", { exact: true })
    .waitFor();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await withMemberInspector(page, async (inspector) => {
    await inspector.getByRole("button", { name: /Claude Code/ }).waitFor();
  });
  assert.equal(await page.getByText("非常用名字", { exact: true }).count(), 0);
  assert.equal(await target.isDisabled(), true);

  assert.equal(journal.additions.length, 5);
  const createJournal = journal.additions[2];
  const addJournal = journal.additions[3];
  const unchanged = counts();
  // Simulate a renderer that lost the successful acknowledgement. Reuse the
  // journal actually captured from this create UI, with the authentic lease
  // token now stale. A reload can succeed only by recovering a stored receipt.
  await journal.seed(createJournal);
  await journal.close();
  await page.reload();
  await page.getByRole("heading", { name: "合成项目", exact: true }).waitFor();
  await withMemberInspector(page, async (inspector) => {
    await inspector.getByRole("button", { name: /Claude Code/ }).waitFor();
  });
  assert.deepEqual(counts(), unchanged);

  const beforeRestart = await browserJournal(page);
  await beforeRestart.seed(addJournal);
  await beforeRestart.close();
  await close();
  const restarted = await launch();
  await restarted.getByText("已加入项目 · 尚未派工", { exact: true }).waitFor();
  await restarted.getByRole("button", { name: "完成", exact: true }).click();
  await withMemberInspector(restarted, async (inspector) => {
    await inspector.getByRole("button", { name: /Claude Code/ }).waitFor();
  });
  assert.equal(
    await restarted.getByLabel("发送给 Codex", { exact: true }).isDisabled(),
    true,
  );
  assert.deepEqual(counts(), unchanged);
  console.log(
    "PASS pending create on reload and pending member add across full restart recover real receipts",
  );

  const narrowSize = await application!.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    window.setSize(800, 500);
    return { minimum: window.getMinimumSize(), actual: window.getSize() };
  });
  assert.deepEqual(narrowSize.minimum, [1000, 700]);
  assert.deepEqual(narrowSize.actual, narrowSize.minimum);
  const memberToggle = restarted.getByRole("button", {
    name: "成员（2）",
    exact: true,
  });
  await memberToggle.waitFor();
  await restarted
    .getByRole("complementary", { name: "项目成员" })
    .waitFor({ state: "hidden" });
  await memberToggle.click();
  await restarted.getByRole("button", { name: /Claude Code/ }).waitFor();
  const narrow = await recordLayout(restarted, "narrow");
  await memberToggle.click();
  await recordLayout(restarted, "narrow-collapsed");
  const factor = await application!.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.setZoomFactor(2);
    return contents.getZoomFactor();
  });
  assert.equal(factor, 2);
  await restarted.waitForFunction(
    (width) => Math.abs(window.innerWidth * 2 - width) <= 2,
    narrow.width,
  );
  const zoomed = await recordLayout(restarted, "zoom-200");
  assert.ok(zoomed.docHeight > zoomed.height);
  await restarted.mouse.move(zoomed.width / 2, zoomed.height / 2);
  await restarted.mouse.wheel(0, 400);
  await restarted.waitForFunction(() => window.scrollY > 0);
  await restarted
    .getByRole("button", { name: "发送", exact: true })
    .scrollIntoViewIfNeeded();
  await restarted.waitForFunction(() => {
    const send = document
      .querySelector(".composer button")
      ?.getBoundingClientRect();
    return send && send.top >= 0 && send.bottom <= window.innerHeight;
  });
  await recordLayout(restarted, "zoom-200-scrolled");
  await restarted
    .getByRole("button", { name: "添加成员", exact: true })
    .click();
  const zoomSheet = restarted.getByRole("dialog", { name: "添加项目成员" });
  await zoomSheet
    .getByRole("heading", { name: "授权摘要" })
    .scrollIntoViewIfNeeded();
  const sheetGeometry = await zoomSheet.evaluate((dialog) => {
    const body = dialog.querySelector(".sheet-content")!;
    return {
      scroll: body.scrollTop,
      width: body.clientWidth,
      docWidth: body.scrollWidth,
    };
  });
  assert.ok(sheetGeometry.scroll > 0);
  assert.ok(sheetGeometry.docWidth <= sheetGeometry.width);
  const sheetButtonsInside = await zoomSheet
    .getByRole("button", { name: "加入项目", exact: true })
    .evaluate((button) => {
      const box = button.getBoundingClientRect();
      return (
        box.left >= 0 &&
        box.right <= window.innerWidth &&
        box.top >= 0 &&
        box.bottom <= window.innerHeight
      );
    });
  assert.equal(sheetButtonsInside, true);
  assert.equal(
    await zoomSheet
      .getByRole("button", { name: "关闭", exact: true })
      .isVisible(),
    true,
  );
  await recordLayout(restarted, "sheet-zoom-200");
  await restarted.keyboard.press("Escape");
  await zoomSheet.waitFor({ state: "hidden" });
  console.log(
    `PASS natural outer ${defaultSize.actual.join("×")} with ${natural.width}×${natural.height} CSS content, emulated 1440×900 wide and 1000×700 compact, minimum outer 1000×700 and actual 200% zoom/scroll`,
  );

  const missing = await browserJournal(restarted);
  await missing.seed(
    JSON.stringify({
      version: 1,
      command: {
        op: "registerConnection",
        payload: {
          requestId: randomUUID(),
          name: "未提交合成渠道",
          provider: "codex",
        },
      },
    }),
  );
  await missing.close();
  await close();
  const missWindow = await launch();
  await missWindow
    .getByText("未找到已提交记录，本次未重做操作", { exact: true })
    .waitFor();
  assert.equal(
    await missWindow
      .getByRole("button", { name: "新建项目", exact: true })
      .isDisabled(),
    true,
  );
  assert.deepEqual(counts(), unchanged);
  await missWindow
    .getByRole("button", { name: "清除待确认记录", exact: true })
    .click();
  assert.equal(
    await missWindow
      .getByRole("button", { name: "新建项目", exact: true })
      .isEnabled(),
    true,
  );
  const invalid = await browserJournal(missWindow);
  await invalid.seed(
    '{"version":1,"command":{"op":"registerConnection","payload":null}}',
  );
  await invalid.close();
  await missWindow.reload();
  await missWindow
    .getByRole("alert")
    .getByText(/无法读取待确认记录/)
    .waitFor();
  assert.equal(
    await missWindow
      .getByRole("button", { name: "新建项目", exact: true })
      .isDisabled(),
    true,
  );
  assert.deepEqual(counts(), unchanged);
  await missWindow
    .getByRole("button", { name: "清除待确认记录", exact: true })
    .click();
  assert.equal(
    await missWindow
      .getByRole("button", { name: "新建项目", exact: true })
      .isEnabled(),
    true,
  );
  console.log(
    "PASS missing and malformed journals block new work, never replay writes and require explicit clearing",
  );

  const conflicting = await browserJournal(missWindow);
  const conflict = JSON.parse(journal.additions[0]);
  conflict.command.payload.name = "与真实回执不同的内容";
  await conflicting.seed(JSON.stringify(conflict));
  await conflicting.close();
  await missWindow.reload();
  await missWindow
    .getByRole("alert")
    .filter({ hasText: "此请求标识已用于不同的操作或内容。" })
    .waitFor();
  assert.deepEqual(counts(), unchanged);
  await missWindow
    .getByRole("button", { name: "清除待确认记录", exact: true })
    .click();
  console.log(
    "PASS a conflicting journal displays the real receipt conflict without replaying it",
  );

  // An owned competing SQLite transaction creates a definite save error.
  // Command journal events prove which request each public submit used.
  await missWindow.getByRole("button", { name: "连接", exact: true }).click();
  await missWindow
    .getByRole("button", { name: "登记连接", exact: true })
    .click();
  const name = missWindow.getByLabel("自定义连接名称（可选）", { exact: true });
  const save = missWindow.getByRole("button", {
    name: "保存连接",
    exact: true,
  });
  const workspace = missWindow.getByRole("main", { name: "Agent Workbench" });
  const pendingWrite = missWindow.getByText("正在确认本地操作…", {
    exact: true,
  });
  const storageError = missWindow
    .getByRole("alert")
    .and(missWindow.getByText("本地记录暂时无法保存或读取。", { exact: true }));
  // The previous error stays visible during a retry. Each completion must
  // show the exact error with no pending write within the same deadline.
  const settledWithStorageError = workspace.filter({
    has: storageError.filter({ visible: true }),
    hasNot: pendingWrite.filter({ visible: true }),
  });
  // Allow the coordinator's 10-second RPC budget plus time to render the reply.
  const lockResponseTimeout = 12_000;
  await name.fill("重试前");
  const retryJournal = await browserJournal(missWindow);
  const blocking = new Database(join(profile, "workbench.sqlite3"), {
    fileMustExist: true,
  });
  let attempt = 1;
  let started = performance.now();
  try {
    blocking.exec("BEGIN IMMEDIATE");
    await save.dblclick();
    await pendingWrite.waitFor();
    assert.equal(await save.isDisabled(), true);
    await settledWithStorageError.waitFor({ timeout: lockResponseTimeout });
    assert.equal(await name.inputValue(), "重试前");
    assert.deepEqual(counts(), unchanged);
    assert.equal(retryJournal.additions.length, 1);
    attempt = 2;
    started = performance.now();
    await save.click();
    await pendingWrite.waitFor();
    await settledWithStorageError.waitFor({ timeout: lockResponseTimeout });
    assert.equal(retryJournal.additions[0], retryJournal.additions[1]);
    assert.deepEqual(counts(), unchanged);
  } catch (error) {
    const state = {
      attempt,
      elapsedMs: Math.round(performance.now() - started),
    };
    try {
      // Capture only this synthetic public workspace and share a short
      // deadline between reading it and writing the diagnostic.
      const signal = AbortSignal.timeout(1_000);
      const snapshot = await workspace.ariaSnapshot({ boxes: true, signal });
      await writeFile(
        join(evidence, "layout-sqlite-lock-failure.json"),
        JSON.stringify({ ...state, snapshot }, null, 2) + "\n",
        { signal },
      );
    } catch {
      console.warn(
        "Could not capture the SQLite lock failure workspace",
        state,
      );
    }
    throw error;
  } finally {
    try {
      if (blocking.inTransaction) blocking.exec("ROLLBACK");
    } finally {
      blocking.close();
    }
  }
  await name.fill("编辑后");
  await save.click();
  await missWindow.getByText("编辑后 · Codex", { exact: true }).waitFor();
  const ids = retryJournal.additions.map(
    (entry) => JSON.parse(entry).command.payload.requestId,
  );
  assert.equal(ids.length, 3);
  assert.notEqual(ids[1], ids[2]);
  const afterRetry = counts();
  assert.equal(afterRetry[0], unchanged[0] + 1);
  assert.equal(afterRetry[3], unchanged[3] + 1);
  await retryJournal.close();
  console.log(
    "PASS actual SQLite save failure retains draft, blocks duplicate clicks and permits same-request retry",
  );
  await application!.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [filePath],
    });
  }, folder);
  const directoryJournal = await browserJournal(missWindow);
  await missWindow
    .getByRole("button", { name: "新建项目", exact: true })
    .click();
  await missWindow.getByLabel("项目名称", { exact: true }).fill("重复目录测试");
  await missWindow
    .getByRole("checkbox", { name: "加入 Codex", exact: true })
    .check();
  await missWindow
    .getByRole("radio", { name: "Codex 设为主 Agent", exact: true })
    .check();
  await missWindow
    .getByRole("button", { name: "选择文件夹", exact: true })
    .click();
  const duplicateDirectory = missWindow
    .getByRole("alert")
    .filter({ hasText: /已关联.*所有项目.*文件夹.*打开/ });
  const create = missWindow.getByRole("button", {
    name: "创建项目",
    exact: true,
  });
  await create.click();
  await duplicateDirectory.waitFor();
  assert.equal(
    await missWindow.getByLabel("项目名称", { exact: true }).inputValue(),
    "重复目录测试",
  );
  await missWindow.getByText(folder, { exact: true }).waitFor();
  const alias = join(area, "same-project-via-symlink");
  await symlink(folder, alias, "dir");
  await application!.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [filePath],
    });
  }, alias);
  await missWindow
    .getByRole("button", { name: "重新选择文件夹", exact: true })
    .click();
  await duplicateDirectory.waitFor({ state: "hidden" });
  await missWindow.getByText(alias, { exact: true }).waitFor();
  await create.click();
  await duplicateDirectory.waitFor();
  assert.equal(
    await missWindow.getByLabel("项目名称", { exact: true }).inputValue(),
    "重复目录测试",
  );
  const directoryAttempts = directoryJournal.additions.map(
    (entry) => JSON.parse(entry).command.payload,
  );
  assert.equal(directoryAttempts.length, 2);
  assert.notEqual(
    directoryAttempts[0].requestId,
    directoryAttempts[1].requestId,
  );
  assert.notEqual(
    directoryAttempts[0].directoryToken,
    directoryAttempts[1].directoryToken,
  );
  assert.deepEqual(counts(), afterRetry);
  await directoryJournal.close();
  await missWindow
    .getByRole("button", { name: "所有项目", exact: true })
    .click();
  await missWindow
    .getByRole("heading", { name: "所有项目", exact: true })
    .waitFor();
  const originalProject = missWindow.getByRole("button", {
    name: "打开项目 合成项目",
    exact: true,
  });
  await originalProject
    .getByText(await realpath(folder), { exact: true })
    .waitFor();
  await originalProject.click();
  await missWindow
    .getByRole("heading", { name: "合成项目", exact: true })
    .waitFor();
  assert.deepEqual(counts(), afterRetry);
  console.log(
    "PASS same folder and symbolic-link duplicate guide users to the original project without a write",
  );
}

/** Seal the files generated by this invocation; failed runs keep partial evidence. */
async function sealEvidence(passed: boolean) {
  await writeFile(
    join(evidence, "run.json"),
    JSON.stringify(
      {
        scenario: workerRecovery ? "worker-recovery" : (focusReview ?? "all"),
        status: passed ? "passed" : "failed",
      },
      null,
      2,
    ) + "\n",
  );
  const files = (await readdir(evidence)).sort();
  const checksums = await Promise.all(
    files.map(async (file) => {
      const data = await readFile(join(evidence, file));
      return `${createHash("sha256").update(data).digest("hex")}  ${file}`;
    }),
  );
  await writeFile(
    join(evidence, "SHA256SUMS.txt"),
    checksums.join("\n") + "\n",
  );
}

let passed = false;
try {
  if (process.argv[2] && !focusReview && !workerRecovery)
    throw new Error(`Unknown UI scenario: ${process.argv[2]}`);
  if (workerRecovery) {
    await runWorkerRecovery({
      launch: async () => {
        const page = await launch();
        return { page, app: application! };
      },
      close,
      counts,
      journal: browserJournal,
      capture: (page) => recordLayout(page, "worker-restart-miss"),
      profile,
      pendingKey,
    });
  } else {
    if (!focusReview) {
      await foundation();
      await close();
    }
    await review();
    if (!focusReview) {
      await close();
      await verifyCatalogRendererRaces(root, area, evidence, electronPath);
    }
  }
  passed = true;
} finally {
  await close();
  await rm(area, { recursive: true, force: true });
  await sealEvidence(passed);
}
