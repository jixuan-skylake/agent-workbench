/**
 * Mac Codex catalog acceptance against the built app's public controls.
 *
 * Default (synthetic G2, author self-check). Hidden windows, one at a time.
 * The runner creates one private test area (mkdtemp, 0700) with its own
 * Electron userData, synthetic home/profile, a 0600 fixture naming only the
 * synthetic home and simulated executable, and the per-run record (a fresh
 * runId plus the area/userData identities). Every enabled launch passes that
 * runId and a fresh launchId; main checks both against the record and claims
 * the launch once. Main runs the repository's frozen helper (pinned by
 * SHA-256) and journals its own children per launch. Launches:
 *   1. no Codex flag: production construct, Codex "disabled";
 *   2. a 0644 fixture, 3. a second userData argument, 4. a 0755 area,
 *   5. a legitimate private area whose record belongs to another run,
 *   6. a private area without any record: all stay "disabled", the journal
 *      and helper log are never created;
 *   7. the synthetic construct: consent, five pages, relations, locate and
 *      both filters, main full-id checks, refresh, revoke, recipient, reload,
 *      and the product Quit with an idle owned helper;
 *   8. the product Quit escalation with a helper ignoring EOF and TERM.
 *
 * Three facts are kept apart (codex-app-lifecycle.ts): a product Quit needs
 * delivery of main's receipt after it registers a deferred Quit callback and
 * the runner's own Electron child exiting with code 0 and no signal.
 * A process exit alone is
 * not a product Quit; test cleanup is labelled as such. Owned-helper exits
 * come only from main's journal of its own children's real exit events, read
 * by an observer that checks this run and the expected launch order and keeps
 * the seen history as a prefix. No process table is scanned. For acceptance,
 * live counters must account for every line before Quit and the best-effort
 * ".failed" marker must be absent afterwards. Failed checks still leave the
 * acquired handle with its own Quit/cleanup obligation and keep the area.
 *
 * `--real` (G3): prepared for a later reviewed run, never executed by the
 * author. See runCodexG3 (codex-g3-runner.ts): the private sample is bound
 * before any profile metadata, evidence or launch; the same per-run gate
 * applies; the user chooses the directory and answers the native sheet.
 */
import assert from "node:assert/strict";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BaseWindow, MessageBoxOptions } from "electron";
import type { ElectronApplication, Locator, Page } from "playwright";
import {
  readCodexG3Spec,
  type CodexG3Sample,
} from "../../src/main/codex-g3-sample.ts";
import {
  QUIT_RECEIPT,
  cleanupOwnedApp,
  launchOwned,
  productQuit,
  withOwnedAcceptance,
  type AcceptanceBody,
  type AcceptanceExit,
  type OwnedApp,
} from "./codex-app-lifecycle.ts";
import { captureCodexProfileMetadata } from "./codex-g3-baseline.ts";
import { runCodexG3, type G3Observation } from "./codex-g3-runner.ts";
import {
  OwnedJournalObserver,
  readJsonLines,
  type RunSummary,
} from "./codex-owned-journal.ts";
import { createCodexTestRun, newLaunchId } from "./codex-test-run.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const userDataFlag = "--workbench-test-user-data=";
const syntheticFlag = "--workbench-test-codex-synthetic=";
const g3Flag = "--workbench-test-codex-g3-spec=";
const g3ShaFlag = "--workbench-test-codex-g3-sha256=";
const runFlag = "--workbench-test-codex-run=";
const launchFlag = "--workbench-test-codex-launch=";
const projectName = "Codex 目录验收项目";
const version = "0.171.0-alpha.13";
const sentinel = "SENTINEL-P3";
const quitLimit = 30_000;

/** The frozen helper's ids. P and S share their first 8 hex digits. */
const ids = {
  P: "0193aaaa-0000-7000-8000-000000000001",
  S: "0193aaaa-0000-7000-8000-000000000002",
  C: "0194cccc-0000-7000-8000-000000000003",
  F: "0195ffff-0000-7000-8000-000000000004",
  X: "0198eeee-0000-7000-8000-000000000005",
  M: "0196dddd-0000-7000-8000-000000000006",
  U: "0197bbbb-0000-7000-8000-000000000007",
  missingParent: "0199aaaa-0000-7000-8000-000000000008",
} as const;
/** Same prefix as P and S, never returned by the helper. */
const notPublished = "0193aaaa-0000-7000-8000-000000000009";

interface Area {
  dir: string;
  userData: string;
  home: string;
  codexHome: string;
  project: string;
  fixture: string;
  journal: string;
  helperLog: string;
  runId: string | null;
  launchIds: string[];
  observer: OwnedJournalObserver;
}

async function prepareArea(options: { record: boolean }): Promise<Area> {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "workbench-codex-catalog-")),
  );
  await chmod(dir, 0o700);
  const userData = join(dir, "workbench");
  const home = join(dir, "home");
  const codexHome = join(home, ".codex");
  const project = join(dir, "synthetic-project");
  const appRoot = join(dir, "Fake.app");
  const executable = join(appRoot, "Contents", "MacOS", "codex");
  await mkdir(userData, { mode: 0o700 });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await mkdir(join(home, ".claude"), { mode: 0o700 });
  await mkdir(project, { mode: 0o700 });
  await mkdir(join(appRoot, "Contents", "MacOS"), { recursive: true });
  await writeFile(executable, "synthetic");
  await writeFile(join(codexHome, "state_5.sqlite"), "");
  const fixture = join(dir, "codex-fixture.json");
  await writeFile(fixture, JSON.stringify({ home, appRoot, executable }), {
    mode: 0o600,
  });
  const journal = join(dir, "codex-owned-children.jsonl");
  const runId = options.record ? await createCodexTestRun(dir, userData) : null;
  return {
    dir,
    userData,
    home,
    codexHome,
    project,
    fixture,
    journal,
    helperLog: join(codexHome, "fake-log.jsonl"),
    runId,
    launchIds: [],
    observer: new OwnedJournalObserver(journal, runId),
  };
}

/** Run and launch flags for one launch in `area` (runId may be overridden). */
function bound(area: Area, runId = area.runId ?? newLaunchId()) {
  const launchId = newLaunchId();
  return {
    launchId,
    args: [`${runFlag}${runId}`, `${launchFlag}${launchId}`],
  };
}

interface Launched {
  app: ElectronApplication;
  page: Page;
  owned: OwnedApp;
}

/**
 * Launch the app and attempt cleanup if readiness fails.
 * PartialLaunchError reports whether cleanup observed the app's exit.
 */
async function launch(
  userData: string,
  extra: string[],
  options: { hidden: boolean; home: string },
): Promise<Launched> {
  const { _electron: electron } = await import("playwright");
  const electronPath: string = createRequire(import.meta.url)("electron");
  const { app: owned, ready } = await launchOwned(
    async () => {
      const app = await electron.launch({
        executablePath: electronPath,
        args: [
          root,
          `${userDataFlag}${userData}`,
          ...(options.hidden ? ["--workbench-test-hidden"] : []),
          ...extra,
        ],
        cwd: root,
        env: { HOME: options.home, NODE_ENV: "test" },
        chromiumSandbox: true,
        timeout: 20_000,
      });
      const child = app.process();
      const exited = new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null)
          resolve({ code: child.exitCode, signal: child.signalCode });
        else child.once("exit", (code, signal) => resolve({ code, signal }));
      });
      const handle: OwnedApp & { electron: ElectronApplication } = {
        electron: app,
        // Register a deferred Quit callback, then return a receipt that the
        // caller must actually receive before it can prove a product Quit.
        requestQuit: () =>
          app.evaluate(({ app }, receipt) => {
            setTimeout(() => app.quit(), 50);
            return receipt;
          }, QUIT_RECEIPT),
        exited,
        hasExited: () => child.exitCode !== null || child.signalCode !== null,
        kill: () => {
          child.kill("SIGKILL");
        },
        close: () => app.close(),
      };
      return handle;
    },
    async (handle) => {
      const page = await handle.electron.firstWindow({ timeout: 10_000 });
      page.setDefaultTimeout(options.hidden ? 8_000 : 300_000);
      await page.waitForFunction(
        () => document.getElementById("startup-status")?.textContent === "",
      );
      return page;
    },
    quitLimit,
  );
  return { app: owned.electron, page: ready, owned };
}

/** Answer only native dialogs, inside main; record Codex sheet options. */
async function stubDialogs(app: ElectronApplication, projectPath: string) {
  await app.evaluate(({ app, dialog }, project) => {
    void app.dock?.hide();
    const host = globalThis as unknown as {
      codexSheets: MessageBoxOptions[];
      codexAnswers: number[];
    };
    host.codexSheets = [];
    host.codexAnswers = [];
    dialog.showOpenDialog = async () => ({
      canceled: false,
      filePaths: [project],
    });
    dialog.showMessageBox = async (
      _window: BaseWindow | MessageBoxOptions,
      options?: MessageBoxOptions,
    ) => {
      // Claude's sheet is never approved here; only queued Codex answers.
      if (options?.title !== "允许读取 Codex 会话目录")
        return { response: 0, checkboxChecked: false };
      host.codexSheets.push(options);
      return {
        response: host.codexAnswers.shift() ?? 0,
        checkboxChecked: false,
      };
    };
  }, projectPath);
}

function answerCodex(app: ElectronApplication, response: number) {
  return app.evaluate((_electron, answer) => {
    (globalThis as unknown as { codexAnswers: number[] }).codexAnswers.push(
      answer,
    );
  }, response);
}

function codexSheets(app: ElectronApplication) {
  return app.evaluate(() =>
    (
      globalThis as unknown as { codexSheets: MessageBoxOptions[] }
    ).codexSheets.map(({ buttons, defaultId, cancelId, detail, title }) => ({
      buttons,
      defaultId,
      cancelId,
      detail,
      title,
    })),
  );
}

type Marker = {
  kind: string;
  specSha256?: string;
  launchId?: string;
  journal?: () => { written: number; failed: number };
};

/** What main actually built (main-only marker, read via main evaluation). */
function construct(app: ElectronApplication) {
  return app.evaluate(({ app }) => {
    const marker = (app as unknown as { codexCatalogConstructForTest?: Marker })
      .codexCatalogConstructForTest;
    if (!marker) return { kind: "absent" };
    const picked: { kind: string; specSha256?: string; launchId?: string } = {
      kind: marker.kind,
    };
    if (marker.specSha256 !== undefined) picked.specSha256 = marker.specSha256;
    if (marker.launchId !== undefined) picked.launchId = marker.launchId;
    return picked;
  });
}

/** Live journal counters of the synthetic construct (null if none). */
function journalHealth(app: ElectronApplication) {
  return app.evaluate(({ app }) => {
    const marker = (app as unknown as { codexCatalogConstructForTest?: Marker })
      .codexCatalogConstructForTest;
    return marker?.journal ? marker.journal() : null;
  });
}

/** Main's exact full-id answer; full ids never enter a Page call. */
function mainMatch(app: ElectronApplication, viewId: string, uuid: string) {
  return app.evaluate(
    ({ app }, input) => {
      const host = app as unknown as {
        matchCatalogRoot?: (
          viewId: string,
          source: string,
          uuid: string,
        ) => { matched: boolean; count: number };
      };
      if (typeof host.matchCatalogRoot !== "function")
        throw new Error("The isolated main comparison is unavailable.");
      return host.matchCatalogRoot(input.viewId, "codex", input.uuid);
    },
    { viewId, uuid },
  );
}

async function createProject(page: Page, projectPath: string) {
  const button = (name: string) =>
    page.getByRole("button", { name, exact: true });
  await button("登记连接").click();
  await page
    .getByLabel("自定义连接名称（可选）", { exact: true })
    .fill("Codex");
  await page
    .getByLabel("渠道", { exact: true })
    .selectOption({ label: "Codex" });
  await button("保存连接").click();
  await page.getByText("Codex", { exact: true }).waitFor();
  await button("新建项目").click();
  await page.getByLabel("项目名称", { exact: true }).fill(projectName);
  await button("选择文件夹").click();
  await page.getByText(projectPath, { exact: true }).waitFor();
  await page.getByRole("checkbox", { name: "加入 Codex", exact: true }).check();
  await page
    .getByRole("radio", { name: "Codex 设为主 Agent", exact: true })
    .check();
  await button("创建项目").click();
  await page.getByRole("heading", { name: projectName, exact: true }).waitFor();
}

async function openExistingProject(page: Page) {
  await page
    .getByRole("navigation", { name: "项目" })
    .getByRole("button", { name: projectName })
    .click();
  await page.getByRole("heading", { name: projectName, exact: true }).waitFor();
}

/** Each userData keeps its project across launches. */
const projects = new Set<string>();
async function enterProject(page: Page, area: Area) {
  if (projects.has(area.userData)) return openExistingProject(page);
  await createProject(page, area.project);
  projects.add(area.userData);
}

function catalog(page: Page) {
  const views = page.getByRole("navigation", { name: "项目视图" });
  const region = page.getByRole("region", { name: "会话目录", exact: true });
  const card = (name: string) =>
    region.getByRole("listitem").filter({
      has: page.getByRole("heading", { level: 3, name, exact: true }),
    });
  const codex = card("Codex");
  const claude = card("Claude Code");
  const list = codex.getByRole("list", {
    name: "已加载的 Codex 会话",
    exact: true,
  });
  return {
    enter: () =>
      views.getByRole("button", { name: "会话", exact: true }).click(),
    leave: () =>
      views.getByRole("button", { name: "主会话", exact: true }).click(),
    viewId: async () => {
      const value = await region.getAttribute("data-catalog-view-id");
      assert.ok(value, "The open catalog has a view id.");
      return value;
    },
    region,
    codex,
    claude,
    status: (locator: Locator) =>
      locator.getByRole("status").first().innerText(),
    button: (name: string) => codex.getByRole("button", { name, exact: true }),
    list,
    /** All loaded rows (unfiltered by attributes) with this label prefix. */
    prefixRows: (prefix: string) =>
      list
        .getByRole("listitem")
        .filter({ has: page.getByText(new RegExp(`^${prefix} · [0-9]+$`)) }),
    row: (prefix: string, archived?: "已归档" | "未归档") => {
      let rows = list
        .getByRole("listitem")
        .filter({ has: page.getByText(new RegExp(`^${prefix} · [0-9]+$`)) });
      if (archived) rows = rows.filter({ hasText: archived });
      return rows;
    },
    observed: (pages: number) =>
      codex.getByText(new RegExp(`已观察 ${pages} 页、`)).waitFor(),
  };
}

type Catalog = ReturnType<typeof catalog>;

/** Strict helper log read; "invalid" fails, "missing" is returned. */
async function helperLog(area: Area) {
  const read = await readJsonLines(area.helperLog);
  if (read.status === "missing") return "missing" as const;
  assert.equal(read.status, "ok", "the helper log must be readable");
  if (read.status !== "ok") throw new Error("unreachable");
  return read.entries;
}

/** This launch's journal summary through the area's history observer. */
async function launchSummary(
  area: Area,
  launchId: string,
): Promise<RunSummary> {
  const read = await area.observer.read({ launchIds: area.launchIds });
  assert.equal(read.status, "ok", "the owned journal must stay provable");
  if (read.status !== "ok") throw new Error("unreachable");
  const summary = read.summary.perRun[launchId];
  assert.ok(summary, "this launch journaled its construct line");
  return summary;
}

async function until(check: () => Promise<boolean>, ms = 8_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

const allExited = (area: Area, launchId: string) => async () =>
  (await launchSummary(area, launchId)).unexited === 0;

const results: Array<[string, "PASS" | "FAIL", string?]> = [];
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
    results.push([name, "PASS"]);
  } catch (error) {
    results.push([name, "FAIL", (error as Error).message.split("\n")[0]]);
    throw error;
  }
}

/** Actual app Quit and fallback outcomes are kept separately from checks. */
const exits: Array<{ launch: string; outcome: AcceptanceExit }> = [];

function acceptance(launched: Launched, launch: string, body: AcceptanceBody) {
  return withOwnedAcceptance(
    launched.owned,
    quitLimit,
    (outcome) => {
      exits.push({ launch, outcome });
    },
    body,
  );
}

/**
 * End a launch through the product Quit. For a synthetic launch the live
 * journal counters must first prove that nothing was dropped. Even when
 * that proof throws, the enclosing acceptance still settles the handle.
 */
async function finish(
  launched: Launched,
  finishQuit: () => Promise<AcceptanceExit>,
  synthetic?: { area: Area; launchId: string },
) {
  if (synthetic) {
    const health = await journalHealth(launched.app);
    const summary = await launchSummary(synthetic.area, synthetic.launchId);
    assert.ok(health, "the synthetic construct exposes its journal counters");
    assert.equal(health.failed, 0, "no journal write failed");
    assert.equal(
      health.written,
      1 + summary.spawned + summary.exited,
      "every journal line written was observed",
    );
  }
  const { quit: outcome } = await finishQuit();
  assert.ok(outcome, "the product Quit result must be available");
  assert.equal(
    outcome.productQuit,
    true,
    `product Quit (${outcome.reason}, code ${String(outcome.code)}, signal ${String(outcome.signal)})`,
  );
  if (synthetic) {
    assert.equal(
      (await launchSummary(synthetic.area, synthetic.launchId)).unexited,
      0,
      "every owned helper of this launch exited",
    );
    await assertNoJournalFailure(synthetic.area);
  }
}

async function assertNoJournalFailure(area: Area) {
  try {
    await lstat(`${area.journal}.failed`);
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ENOENT");
    return;
  }
  assert.fail("main reported a failed journal write");
}

/** Launches 1–6: every one must stay disabled and start nothing. */
async function disabledConstruct(area: Area, extra: string[], name: string) {
  const launched = await launch(area.userData, extra, {
    hidden: true,
    home: area.home,
  });
  await acceptance(launched, name, async (finishQuit) => {
    await stubDialogs(launched.app, area.project);
    await step(name, async () => {
      assert.deepEqual(await construct(launched.app), { kind: "off" });
      await enterProject(launched.page, area);
      const view = catalog(launched.page);
      await view.enter();
      await view.codex.getByRole("status").first().waitFor();
      assert.equal(await view.status(view.codex), "此版本默认关闭 Codex 读取");
      assert.equal(
        await view.region
          .getByRole("button", { name: "允许读取 Codex 会话" })
          .count(),
        0,
      );
      assert.equal(await view.status(view.claude), "尚未允许读取");
      // Strict: never created (ENOENT), not unreadable or emptied.
      assert.equal(
        (await area.observer.read({ launchIds: [] })).status,
        "missing",
      );
      assert.equal(await helperLog(area), "missing");
      await view.leave();
      await finish(launched, finishQuit);
    });
  });
}

async function walkFivePages(
  app: ElectronApplication,
  area: Area,
  launchId: string,
  view: Catalog,
) {
  await step("P3-02 consent cancel then allow", async () => {
    await view.button("允许读取 Codex 会话").waitFor();
    assert.equal(await view.status(view.codex), "尚未允许读取");
    await answerCodex(app, 0);
    await view.button("允许读取 Codex 会话").click();
    assert.ok(await until(async () => (await codexSheets(app)).length === 1));
    await view.button("允许读取 Codex 会话").waitFor();
    assert.equal(await view.button("刷新").count(), 0);
    const [sheet] = await codexSheets(app);
    assert.deepEqual(sheet!.buttons, ["取消", "允许读取 Codex 会话"]);
    assert.equal(sheet!.defaultId, 0);
    assert.equal(sheet!.cancelId, 0);
    assert.ok(sheet!.detail!.includes(`项目目录：${area.project}\n`));
    assert.ok(
      sheet!.detail!.includes(`默认 Codex 资料目录：${area.codexHome}\n`),
    );
    assert.ok(sheet!.detail!.includes(version));
    assert.ok(!sheet!.detail!.includes("Claude"));
    // The construct line exists; nothing may have been spawned.
    assert.equal(
      (await launchSummary(area, launchId)).spawned,
      0,
      "cancel starts nothing",
    );
    await answerCodex(app, 1);
    await view.button("允许读取 Codex 会话").click();
    await view.button("刷新").waitFor();
    assert.equal(await view.status(view.codex), "已允许，尚未读取");
    assert.equal(
      (await launchSummary(area, launchId)).spawned,
      0,
      "a grant starts nothing",
    );
  });

  await step(
    "P3-04/05/06 five pages, relations, locate and filters",
    async () => {
      await view.button("刷新").click();
      await view.observed(1);
      assert.equal(
        await view.status(view.codex),
        "已加载部分索引结果，可继续加载",
      );
      const c = view.row("0194cccc");
      assert.equal(await c.getByText("子 Agent", { exact: true }).count(), 1);
      assert.equal(
        await c.getByText("父会话未加载", { exact: true }).count(),
        1,
      );
      await view.button("加载更多").click();
      await view.observed(2);
      await view.button("加载更多").click();
      await view.observed(3);
      await view.codex.getByText("本页排除 1 项，去重 0 项。").waitFor();
      const f = view.row("0195ffff");
      assert.equal(await f.getByText("分叉", { exact: true }).count(), 1);
      assert.equal(
        await f.getByText("来源会话未加载", { exact: true }).count(),
        1,
      );
      assert.equal(await view.row("0198eeee").count(), 0, "other cwd excluded");
      await view.button("加载更多").click();
      await view.observed(4);
      await view.codex.getByText("本页排除 0 项，去重 1 项。").waitFor();
      assert.equal(await view.prefixRows("0193aaaa").count(), 2);
      const p = view.row("0193aaaa", "已归档");
      const s = view.row("0193aaaa", "未归档");
      assert.equal(await p.count(), 1);
      assert.equal(await s.count(), 1);
      assert.equal(await s.getByText("会话", { exact: true }).count(), 1);
      const pLabel = (
        await p.getByText(/^0193aaaa · [0-9]+$/).innerText()
      ).trim();
      const locateParent = c.getByRole("button", {
        name: `定位父会话 ${pLabel}`,
        exact: true,
      });
      await locateParent.waitFor();
      await f
        .getByRole("button", { name: `定位来源会话 ${pLabel}`, exact: true })
        .waitFor();
      await view.button("加载更多").click();
      await view.observed(5);
      assert.equal(
        await view.status(view.codex),
        "本次索引查询已结束（范围有限，不代表全部历史）",
      );
      await view.codex
        .getByText(/已加载 6 个唯一会话 · 已观察 5 页、\s*8 项来源记录/)
        .waitFor();
      assert.equal(await view.button("加载更多").count(), 0);
      const m = view.row("0196dddd");
      assert.equal(
        await m.getByText("父会话未加载", { exact: true }).count(),
        1,
      );
      const u = view.row("0197bbbb");
      assert.equal(await u.getByText("类型未知", { exact: true }).count(), 1);
      assert.equal(await u.getByText("关系未知", { exact: true }).count(), 1);

      await locateParent.focus();
      await locateParent.press("Enter");
      const pButton = p.getByRole("button").first();
      const sButton = s.getByRole("button").first();
      assert.equal(await pButton.getAttribute("aria-pressed"), "true");
      assert.equal(await sButton.getAttribute("aria-pressed"), "false");
      assert.equal(
        await pButton.evaluate((node) => document.activeElement === node),
        true,
      );

      // A parent hidden by the filter is reported, not silently selected;
      // the hint disappears when the filter shows it again.
      const filter = view.codex.getByLabel("筛选已加载记录");
      await filter.selectOption("no");
      assert.equal(await view.row("0193aaaa", "已归档").count(), 0);
      await c.getByRole("button", { name: `定位父会话 ${pLabel}` }).click();
      const hint = view.codex.getByText("父会话已加载，但被当前筛选隐藏");
      await hint.waitFor();
      // Explicit archived filter: only the three archived rows, no active C.
      await filter.selectOption("yes");
      assert.equal(await view.row("0194cccc").count(), 0);
      assert.equal(await view.list.getByRole("listitem").count(), 3);
      await filter.selectOption("all");
      await hint.waitFor({ state: "hidden" });
      assert.equal(await view.list.getByRole("listitem").count(), 6);
      const log = await helperLog(area);
      assert.notEqual(log, "missing");
      assert.equal(
        (log as Record<string, unknown>[]).filter((entry) => entry.frame)
          .length,
        7,
        "filtering issued no request",
      );
    },
  );

  await step("P3-13 projection hides vendor text and full ids", async () => {
    const html = await view.region.evaluate((node) => node.outerHTML);
    assert.equal(html.includes(sentinel), false);
    for (const id of [...Object.values(ids), notPublished])
      assert.equal(html.toLowerCase().includes(id), false);
  });

  await step(
    "G3 identity helper: main confirms exact published ids only",
    async () => {
      const viewId = await view.viewId();
      const hit = { matched: true, count: 1 };
      const miss = { matched: false, count: 0 };
      for (const id of [ids.P, ids.S, ids.C, ids.F, ids.M, ids.U])
        assert.deepEqual(await mainMatch(app, viewId, id), hit, id);
      for (const id of [ids.X, ids.missingParent, notPublished])
        assert.deepEqual(await mainMatch(app, viewId, id), miss, id);
    },
  );

  await step(
    "P3-04 frames, lanes and cursors seen by the owned helper",
    async () => {
      const log = (await helperLog(area)) as Record<string, unknown>[];
      assert.deepEqual(
        log.filter((entry) => entry.launch).map((entry) => entry.launch),
        ["preflight", "server"],
      );
      const frames = log
        .filter((entry) => entry.frame)
        .map(
          (entry) =>
            entry.frame as { method: string; params?: Record<string, unknown> },
        );
      assert.deepEqual(
        frames.map((frame) => frame.method),
        [
          "initialize",
          "initialized",
          "thread/list",
          "thread/list",
          "thread/list",
          "thread/list",
          "thread/list",
        ],
      );
      const lists = frames.filter((frame) => frame.method === "thread/list");
      assert.deepEqual(
        lists.map((frame) => [frame.params!.archived, frame.params!.cursor]),
        [
          [false, null],
          [false, "a1"],
          [false, "a2"],
          [true, null],
          [true, "z1"],
        ],
      );
      for (const frame of lists) assert.equal(frame.params!.cwd, area.project);
      // The walk ended: the helper got EOF and the parent saw its real exit.
      assert.ok(
        await until(async () => {
          const entries = await helperLog(area);
          return (
            entries !== "missing" && entries.some((entry) => entry.eof === true)
          );
        }),
      );
      assert.ok(await until(allExited(area, launchId)), "owned helper exited");
      assert.deepEqual((await launchSummary(area, launchId)).launches, [
        "preflight",
        "server",
      ]);
    },
  );
}

/** Launch 7: the synthetic construct end to end. */
async function syntheticConstruct(area: Area) {
  const { launchId, args } = bound(area);
  area.launchIds.push(launchId);
  const launched = await launch(
    area.userData,
    [`${syntheticFlag}${area.fixture}`, ...args],
    { hidden: true, home: area.home },
  );
  const { app, page } = launched;
  await acceptance(launched, launchId, async (finishQuit) => {
    await stubDialogs(app, area.project);
    assert.deepEqual(await construct(app), { kind: "synthetic", launchId });
    await enterProject(page, area);
    const view = catalog(page);
    await view.enter();
    await walkFivePages(app, area, launchId, view);
    const evidence = process.env.WORKBENCH_CODEX_UI_EVIDENCE;
    if (evidence && isAbsolute(evidence))
      await view.codex.screenshot({
        path: join(evidence, "codex-card-synthetic.png"),
      });

    await step(
      "P3-07 refresh clears and restarts from active/null",
      async () => {
        await view.button("刷新").click();
        await view.observed(1);
        assert.equal(await view.list.getByRole("listitem").count(), 1);
        const viewId = await view.viewId();
        assert.deepEqual(await mainMatch(app, viewId, ids.C), {
          matched: true,
          count: 1,
        });
        assert.deepEqual(await mainMatch(app, viewId, ids.P), {
          matched: false,
          count: 0,
        });
        assert.deepEqual((await launchSummary(area, launchId)).launches, [
          "preflight",
          "server",
          "preflight",
          "server",
        ]);
      },
    );

    await step(
      "P3-08 revoke clears rows, main matches and the helper",
      async () => {
        const viewId = await view.viewId();
        await view.button("撤回读取权限").click();
        await view.button("允许读取 Codex 会话").waitFor();
        assert.equal(await view.list.count(), 0);
        assert.equal(await view.codex.getByRole("listitem").count(), 0);
        assert.deepEqual(await mainMatch(app, viewId, ids.C), {
          matched: false,
          count: 0,
        });
        assert.ok(
          await until(allExited(area, launchId)),
          "owned helper exited",
        );
      },
    );

    await step("P3-12 primary agent and recipient unchanged", async () => {
      assert.equal(await view.status(view.claude), "尚未允许读取");
      await view.leave();
      const composer = page.getByLabel("发送给 Codex", { exact: true });
      await composer.waitFor();
      assert.equal(await composer.isDisabled(), true);
    });

    await step("P3-09 reload needs a new grant", async () => {
      await view.enter();
      await answerCodex(app, 1);
      await view.button("允许读取 Codex 会话").click();
      await view.button("刷新").click();
      await view.observed(1);
      await page.reload();
      await page.waitForFunction(
        () => document.getElementById("startup-status")?.textContent === "",
      );
      await openExistingProject(page);
      const reopened = catalog(page);
      await reopened.enter();
      await reopened.button("允许读取 Codex 会话").waitFor();
      assert.equal(await reopened.list.count(), 0);
      assert.ok(await until(allExited(area, launchId)), "owned helper exited");
    });

    await step(
      "P3-11 product Quit waits for the idle owned helper",
      async () => {
        const reopened = catalog(page);
        await answerCodex(app, 1);
        await reopened.button("允许读取 Codex 会话").click();
        await reopened.button("刷新").click();
        await reopened.observed(1);
        assert.equal(
          (await launchSummary(area, launchId)).unexited,
          1,
          "idle helper",
        );
        const eofBefore = (
          (await helperLog(area)) as Record<string, unknown>[]
        ).filter((entry) => entry.eof).length;
        await finish(launched, finishQuit, { area, launchId });
        const eofAfter = (
          (await helperLog(area)) as Record<string, unknown>[]
        ).filter((entry) => entry.eof).length;
        assert.equal(eofAfter, eofBefore + 1, "Quit ended stdin before exit");
      },
    );
  });
}

/** Launch 8: helper ignores EOF and TERM; the product Quit must escalate. */
async function quitEscalation(area: Area) {
  await writeFile(
    join(area.codexHome, "fake-scenario.json"),
    JSON.stringify({ onEof: "ignore", onTerm: "ignore" }),
  );
  const { launchId, args } = bound(area);
  area.launchIds.push(launchId);
  const launched = await launch(
    area.userData,
    [`${syntheticFlag}${area.fixture}`, ...args],
    { hidden: true, home: area.home },
  );
  await acceptance(launched, launchId, async (finishQuit) => {
    await stubDialogs(launched.app, area.project);
    await step("P3-11 product Quit escalates EOF → TERM → KILL", async () => {
      assert.deepEqual(await construct(launched.app), {
        kind: "synthetic",
        launchId,
      });
      await openExistingProject(launched.page);
      const view = catalog(launched.page);
      await view.enter();
      await answerCodex(launched.app, 1);
      await view.button("允许读取 Codex 会话").click();
      await view.button("刷新").click();
      await view.observed(1);
      assert.equal(
        (await launchSummary(area, launchId)).unexited,
        1,
        "idle helper",
      );
      await finish(launched, finishQuit, { area, launchId });
      // The helper was killed as planned; the app itself quit normally.
      assert.equal(
        (await launchSummary(area, launchId)).signals.at(-1),
        "SIGKILL",
        "escalated to KILL",
      );
    });
  });
}

async function verifySynthetic() {
  const area = await prepareArea({ record: true });
  const stale = await prepareArea({ record: true });
  const unbound = await prepareArea({ record: false });
  let clean = false;
  try {
    await disabledConstruct(area, [], "P3-01 production construct is disabled");
    const loose = join(area.dir, "loose-fixture.json");
    await copyFile(area.fixture, loose);
    await chmod(loose, 0o644);
    await disabledConstruct(
      area,
      [`${syntheticFlag}${loose}`, ...bound(area).args],
      "P3-01/I4 0644 fixture stays disabled",
    );
    await disabledConstruct(
      area,
      [
        `${userDataFlag}${area.userData}`,
        `${syntheticFlag}${area.fixture}`,
        ...bound(area).args,
      ],
      "I4 a second userData argument stays disabled",
    );
    await chmod(area.dir, 0o755);
    try {
      await disabledConstruct(
        area,
        [`${syntheticFlag}${area.fixture}`, ...bound(area).args],
        "I4 a non-private area stays disabled",
      );
    } finally {
      await chmod(area.dir, 0o700);
    }
    // A legitimate private area of another run: this run's id does not match.
    await disabledConstruct(
      stale,
      [`${syntheticFlag}${stale.fixture}`, ...bound(stale, area.runId!).args],
      "I4 a stale private area of another run stays disabled",
    );
    await disabledConstruct(
      unbound,
      [`${syntheticFlag}${unbound.fixture}`, ...bound(unbound).args],
      "I4 a private area without a run record stays disabled",
    );
    await syntheticConstruct(area);
    await quitEscalation(area);
    clean =
      exits.length === 8 &&
      exits.every(({ outcome }) => outcome.quit?.productQuit === true);
  } finally {
    for (const [name, outcome, note] of results)
      console.log(`${outcome} ${name}${note ? ` — ${note}` : ""}`);
    for (const exit of exits)
      console.log(`应用退出与测试清理：${JSON.stringify(exit)}`);
    // Remove an area only when its journal stayed provable with every owned
    // child exited and every product Quit succeeded.
    for (const each of [area, stale, unbound]) {
      const read = await each.observer
        .read({ launchIds: each.launchIds })
        .catch(() => ({ status: "invalid" as const }));
      const childrenGone =
        read.status === "missing" ||
        (read.status === "ok" && read.summary.unexited === 0);
      if (clean && childrenGone)
        await rm(each.dir, { recursive: true, force: true });
      else {
        console.log(`保留合成测试区以便核查：${each.dir}`);
        process.exitCode = 1;
      }
    }
  }
}

/** G3 steps (prepared only; the author never runs this path). */
async function verifyG3(specPath: string) {
  const codexHome = join(await realpath(homedir()), ".codex");
  const report = await runCodexG3(specPath, {
    readSpec: (path) => readCodexG3Spec(path),
    capture: () => captureCodexProfileMetadata(codexHome),
    createEvidence: async () => {
      const dir = join(dirname(specPath), `codex-g3-${Date.now()}`);
      await mkdir(dir, { mode: 0o700 });
      return {
        write: (name, data) =>
          writeFile(join(dir, `${name}.json`), JSON.stringify(data), {
            mode: 0o600,
            flag: "wx",
          }),
      };
    },
    launch: async (sample) => {
      const area = await realpath(
        await mkdtemp(join(tmpdir(), "workbench-g3-")),
      );
      const userData = join(area, "workbench");
      await mkdir(userData, { mode: 0o700 });
      // The same per-run gate as G2: a fresh record, one launch id.
      const runId = await createCodexTestRun(area, userData);
      const launchId = newLaunchId();
      const launched = await launch(
        userData,
        [
          `${g3Flag}${specPath}`,
          `${g3ShaFlag}${sample.sha256}`,
          `${runFlag}${runId}`,
          `${launchFlag}${launchId}`,
        ],
        { hidden: false, home: homedir() },
      );
      const view = catalog(launched.page);
      const kinds: Record<string, string> = {
        会话: "session",
        分叉: "fork",
        "子 Agent": "child",
        类型未知: "unknown",
      };
      return {
        launchId,
        construct: () => construct(launched.app),
        observe: async (samples: readonly CodexG3Sample[]) => {
          console.log("请在原生选择框中亲自选择本次获准的项目目录。");
          await createProject(launched.page, sample.spec.projectPath);
          await view.enter();
          await view.button("允许读取 Codex 会话").waitFor();
          console.log(
            "请核对 Codex 原生授权框的目录、默认资料目录和组件版本，再亲自决定是否允许。",
          );
          await view.button("允许读取 Codex 会话").click();
          await view.button("刷新").click();
          let pages = 1;
          await view.observed(pages);
          while (await view.button("加载更多").isVisible()) {
            await view.button("加载更多").click();
            await view.observed(++pages);
          }
          const filter = view.codex.getByLabel("筛选已加载记录");
          if (await filter.count()) await filter.selectOption("all");
          const viewId = await view.viewId();
          const observations: G3Observation[] = [];
          for (const each of samples) {
            const rows = view.prefixRows(each.threadId.slice(0, 8));
            const prefixRows = await rows.count();
            const { matched } = await mainMatch(
              launched.app,
              viewId,
              each.threadId,
            );
            let row: G3Observation["row"];
            if (prefixRows === 1) {
              const single = rows.first();
              const text = await single.getByRole("button").first().innerText();
              row = {
                updatedAt: await single
                  .locator("time")
                  .first()
                  .getAttribute("datetime"),
                archived: text.includes("已归档")
                  ? "yes"
                  : text.includes("未归档")
                    ? "no"
                    : "unknown",
                kind:
                  Object.entries(kinds).find(([label]) =>
                    text.includes(label),
                  )?.[1] ?? "unknown",
              };
            }
            observations.push({ prefixRows, mainMatched: matched, row });
          }
          return observations;
        },
        revoke: async (samples: readonly CodexG3Sample[]) => {
          const viewId = await view.viewId();
          await view.button("撤回读取权限").click();
          await view.button("允许读取 Codex 会话").waitFor();
          let mainMisses = 0;
          for (const each of samples)
            if (!(await mainMatch(launched.app, viewId, each.threadId)).matched)
              mainMisses++;
          return {
            rows: await view.codex.getByRole("listitem").count(),
            mainMisses,
          };
        },
        quit: async () => {
          const outcome = await productQuit(launched.owned, 60_000);
          if (outcome.productQuit)
            await rm(area, { recursive: true, force: true });
          return outcome;
        },
        cleanup: () => cleanupOwnedApp(launched.owned, 60_000),
      };
    },
  });
  const counts = report.samples.reduce<Record<string, number>>(
    (total, decision) => ({ ...total, [decision]: (total[decision] ?? 0) + 1 }),
    {},
  );
  console.log(
    `G3 ${report.verdict}${report.reason ? `（${report.reason}）` : ""}：样本判定 ${JSON.stringify(counts)}；撤权清空 ${String(report.revokeCleared)}；产品退出 ${report.appQuit ? `${report.appQuit.reason}/${String(report.appQuit.code)}/${String(report.appQuit.signal)}` : "未启动"}；部分启动 ${report.partialLaunch ? String(report.partialLaunch.exitObserved) : "无"}；样本未变 ${String(report.sampleUnchanged)}；资料目录元数据 ${report.baseline?.verdict ?? "未取"}。`,
  );
  if (report.verdict !== "PASS") process.exitCode = 1;
}

const mode = process.argv.slice(2);
const realMode = mode[0] === "--real";
if (mode.length > 1 || (mode.length === 1 && !realMode)) {
  console.error("用法为 node tests/ui/codex-catalog.spec.ts，可加 --real。");
  process.exitCode = 2;
} else if (
  [
    "DEBUG_FILE",
    "DEBUG",
    "PWDEBUG",
    "npm_config_pwdebug",
    "npm_package_config_pwdebug",
  ].some((name) => Object.hasOwn(process.env, name))
) {
  console.error("验收未执行。请关闭 Playwright 调试配置。");
  process.exitCode = 2;
} else if (process.platform !== "darwin") {
  console.log("当前平台跳过 Mac Codex 目录测试。");
} else if (realMode) {
  const specPath = process.env.WORKBENCH_CODEX_G3_SPEC;
  if (
    Object.hasOwn(process.env, "CI") ||
    !specPath ||
    !isAbsolute(specPath) ||
    ["CODEX_HOME", "CODEX_SQLITE_HOME"].some((name) =>
      Object.hasOwn(process.env, name),
    )
  ) {
    console.log("G3 未执行。缺少私有样本、当次同意或默认来源条件。");
  } else {
    try {
      await verifyG3(specPath);
    } catch {
      console.error("G3 未通过。请核对本次原生操作与会话目录的可见状态。");
      process.exitCode = 1;
    }
  }
} else {
  console.log("真实 G3 未执行。本次只测试独立合成 Codex 目录。");
  await verifySynthetic();
}
