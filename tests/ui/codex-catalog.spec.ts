/**
 * Mac Codex catalog acceptance against the built app's public controls.
 *
 * Default (synthetic G2, author self-check): hidden windows, a private area
 * with its own Electron userData, synthetic home/profile, a copy of the owned
 * fake helper (tests/fixtures/fake-codex-helper.mjs) and frozen five-page
 * data. Three launches, one window at a time:
 *   1. no Codex flag: the production construct shows Codex "disabled";
 *   2. a synthetic flag whose fixture is not owner-only: still disabled;
 *   3. the synthetic construct: consent cancel/allow, five pages over two
 *      lanes, relations and parent locate, filter, refresh, revoke, primary
 *      agent unchanged, reload, and the real Quit barrier with owned exit.
 * Only native dialogs are answered by a main-process stub; main, preload,
 * IPC, renderer and the helper process are real. No official component and
 * no real profile are used.
 *
 * `--real` (G3): prepared for a later reviewed run, never executed by the
 * author. It requires a private owner-only sample file named by
 * WORKBENCH_CODEX_G3_SPEC, a visible window, the user's own directory choice
 * and the user's own answer in the native Codex sheet. It records only a
 * metadata baseline of the default profile before and after, privately, and
 * prints counts and booleans.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import type { BaseWindow, MessageBoxOptions } from "electron";
import type { ElectronApplication, Locator, Page } from "playwright";
import {
  captureCodexProfileMetadata,
  compareCodexProfileMetadata,
} from "./codex-g3-baseline.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const helperSource = join(root, "tests/fixtures/fake-codex-helper.mjs");
const syntheticFlag = "--workbench-test-codex-synthetic=";
const g3Flag = "--workbench-test-codex-g3-spec=";
const projectName = "Codex 目录验收项目";
const version = "0.171.0-alpha.13";
const sentinel = "SENTINEL-P3";

/** Frozen synthetic thread ids. P and S share their first 8 hex digits. */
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

function thread(
  id: string,
  cwd: string,
  updatedAt: number,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    cwd,
    ephemeral: false,
    updatedAt,
    createdAt: updatedAt,
    source: "cli",
    forkedFromId: null,
    parentThreadId: null,
    sessionId: id,
    // Extra vendor fields the product must drop without showing them.
    preview: `${sentinel}-PREVIEW-${id}`,
    name: `${sentinel}-NAME-${id}`,
    status: { type: "notLoaded" },
    turns: [],
    ...extra,
  };
}

/** The five frozen pages (QA plan scenario, simplified to these labels). */
function scenario(project: string) {
  const spawn = (parent: string) => ({
    source: { subAgent: { thread_spawn: { parent_thread_id: parent } } },
    parentThreadId: parent,
  });
  return {
    server: {
      secret: `${sentinel}-WARNING`,
      pages: {
        "active:": {
          result: {
            data: [thread(ids.C, project, 1_780_000_300, spawn(ids.P))],
            nextCursor: "a1",
          },
        },
        "active:a1": { result: { data: [], nextCursor: "a2" } },
        "active:a2": {
          result: {
            data: [
              thread(ids.F, project, 1_780_000_400, { forkedFromId: ids.P }),
              thread(ids.S, project, 1_780_000_200),
              // Same prefix as the project but another directory: excluded.
              thread(ids.X, `${project}/sub`, 1_780_000_500),
            ],
            nextCursor: null,
          },
        },
        "archived:": {
          result: {
            data: [
              thread(ids.P, project, 1_780_000_100),
              thread(ids.S, project, 1_780_000_200),
            ],
            nextCursor: "z1",
          },
        },
        "archived:z1": {
          result: {
            data: [
              thread(ids.M, project, 1_780_000_600, spawn(ids.missingParent)),
              // A self fork is contradictory evidence: kind unknown.
              thread(ids.U, project, 1_780_000_700, { forkedFromId: ids.U }),
            ],
            nextCursor: null,
          },
        },
      },
    },
  };
}

interface Area {
  dir: string;
  userData: string;
  home: string;
  codexHome: string;
  project: string;
  fixture: string;
}

async function prepareArea(): Promise<Area> {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "workbench-codex-catalog-")),
  );
  const userData = join(dir, "workbench");
  const home = join(dir, "home");
  const codexHome = join(home, ".codex");
  const project = join(dir, "synthetic-project");
  const appRoot = join(dir, "Fake.app");
  const executable = join(appRoot, "Contents", "MacOS", "codex");
  const helperScript = join(dir, "fake-codex-helper.mjs");
  await mkdir(userData, { mode: 0o700 });
  await mkdir(codexHome, { recursive: true, mode: 0o700 });
  await mkdir(join(home, ".claude"), { mode: 0o700 });
  await mkdir(project, { mode: 0o700 });
  await mkdir(join(appRoot, "Contents", "MacOS"), { recursive: true });
  await writeFile(executable, "synthetic");
  await copyFile(helperSource, helperScript);
  await writeFile(join(codexHome, "state_5.sqlite"), "");
  await writeFile(
    join(codexHome, "fake-scenario.json"),
    JSON.stringify(scenario(project)),
  );
  const fixture = join(dir, "codex-fixture.json");
  await writeFile(
    fixture,
    JSON.stringify({ home, appRoot, executable, helperScript }),
    { mode: 0o600 },
  );
  return { dir, userData, home, codexHome, project, fixture };
}

async function launch(
  area: Area,
  extra: string[],
  options: { hidden: boolean; home?: string } = { hidden: true },
) {
  const { _electron: electron } = await import("playwright");
  const electronPath: string = createRequire(import.meta.url)("electron");
  const app = await electron.launch({
    executablePath: electronPath,
    args: [
      root,
      `--workbench-test-user-data=${area.userData}`,
      ...(options.hidden ? ["--workbench-test-hidden"] : []),
      ...extra,
    ],
    cwd: root,
    env: { HOME: options.home ?? area.home, NODE_ENV: "test" },
    chromiumSandbox: true,
    timeout: 20_000,
  });
  const page = await app.firstWindow({ timeout: 10_000 });
  page.setDefaultTimeout(options.hidden ? 8_000 : 300_000);
  await page.waitForFunction(
    () => document.getElementById("startup-status")?.textContent === "",
  );
  return { app, page };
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
    region,
    codex,
    claude,
    status: (locator: Locator) =>
      locator.getByRole("status").first().innerText(),
    button: (name: string) => codex.getByRole("button", { name, exact: true }),
    list,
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

async function fakeLog(area: Area) {
  try {
    return (await readFile(join(area.codexHome, "fake-log.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

const pgrep = promisify(execFile);
/** Owned fake helpers still alive, identified by this area's script path. */
async function ownedHelpers(area: Area): Promise<number> {
  try {
    const { stdout } = await pgrep("/usr/bin/pgrep", [
      "-f",
      join(area.dir, "fake-codex-helper.mjs"),
    ]);
    return stdout.trim().split("\n").filter(Boolean).length;
  } catch {
    return 0; // pgrep exits 1 when nothing matches.
  }
}

async function until(check: () => Promise<boolean>, ms = 8_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

const results: Array<[string, "PASS" | "FAIL" | "NOT RUN", string?]> = [];
async function step(name: string, body: () => Promise<void>) {
  try {
    await body();
    results.push([name, "PASS"]);
  } catch (error) {
    results.push([name, "FAIL", (error as Error).message.split("\n")[0]]);
    throw error;
  }
}

/** Launch 1 and 2: the production construct and a rejected fixture. */
async function disabledConstruct(area: Area, extra: string[], name: string) {
  const { app, page } = await launch(area, extra);
  try {
    await stubDialogs(app, area.project);
    await step(name, async () => {
      await createProjectOnce(page, area.project);
      const view = catalog(page);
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
      assert.equal((await fakeLog(area)).length, 0, "no Codex launch");
      await view.leave();
    });
  } finally {
    await app.close();
  }
}

let projectCreated = false;
/** The project persists in the shared userData across the launches. */
async function createProjectOnce(page: Page, projectPath: string) {
  if (!projectCreated) {
    await createProject(page, projectPath);
    projectCreated = true;
    return;
  }
  await openExistingProject(page);
}

async function openExistingProject(page: Page) {
  await page
    .getByRole("navigation", { name: "项目" })
    .getByRole("button", { name: projectName })
    .click();
  await page.getByRole("heading", { name: projectName, exact: true }).waitFor();
}

async function walkFivePages(
  app: ElectronApplication,
  area: Area,
  view: Catalog,
) {
  await step("P3-02 consent cancel then allow", async () => {
    await view.button("允许读取 Codex 会话").waitFor();
    assert.equal(await view.status(view.codex), "尚未允许读取");
    await answerCodex(app, 0);
    await view.button("允许读取 Codex 会话").click();
    await until(async () => (await codexSheets(app)).length === 1);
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
    assert.equal((await fakeLog(area)).length, 0, "cancel starts nothing");
    await answerCodex(app, 1);
    await view.button("允许读取 Codex 会话").click();
    await view.button("刷新").waitFor();
    assert.equal(await view.status(view.codex), "已允许，尚未读取");
    assert.equal((await fakeLog(area)).length, 0, "a grant starts nothing");
  });

  await step(
    "P3-04/05/06 five pages, relations, locate and filter",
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
      assert.equal(
        await view.row("0193aaaa").count(),
        2,
        "P and S only once each",
      );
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

      // Locate by keyboard: the same-prefix session S must not be chosen.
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

      // A parent hidden by the filter is reported, not silently selected.
      const filter = view.codex.getByLabel("筛选已加载记录");
      await filter.selectOption("no");
      assert.equal(await view.row("0193aaaa", "已归档").count(), 0);
      await c.getByRole("button", { name: `定位父会话 ${pLabel}` }).click();
      await view.codex.getByText("父会话已加载，但被当前筛选隐藏").waitFor();
      await filter.selectOption("yes");
      assert.equal(await view.row("0194cccc").count(), 0);
      await filter.selectOption("all");
      assert.equal(
        (await fakeLog(area)).filter((entry) => entry.frame).length,
        7,
        "filtering issued no request",
      );
    },
  );

  await step("P3-13 projection hides vendor text and full ids", async () => {
    const html = await view.region.evaluate((node) => node.outerHTML);
    assert.equal(html.includes(sentinel), false);
    for (const id of Object.values(ids))
      assert.equal(html.toLowerCase().includes(id), false);
  });

  await step(
    "P3-04 frames, lanes and cursors seen by the owned helper",
    async () => {
      const log = await fakeLog(area);
      const launches = log.filter((entry) => entry.launch);
      assert.deepEqual(
        launches.map((entry) => entry.launch),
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
      // The walk ended, so the helper received EOF and actually exited.
      assert.ok(
        await until(async () =>
          (await fakeLog(area)).some((entry) => entry.eof === true),
        ),
      );
      assert.ok(await until(async () => (await ownedHelpers(area)) === 0));
    },
  );
}

async function syntheticConstruct(area: Area) {
  const { app, page } = await launch(area, [`${syntheticFlag}${area.fixture}`]);
  let quitChecked = false;
  try {
    await stubDialogs(app, area.project);
    await createProjectOnce(page, area.project);
    const view = catalog(page);
    await view.enter();
    await walkFivePages(app, area, view);
    const evidence = process.env.WORKBENCH_CODEX_UI_EVIDENCE;
    if (evidence && isAbsolute(evidence)) {
      await view.codex.screenshot({
        path: join(evidence, "codex-card-synthetic.png"),
      });
    }

    await step(
      "P3-07 refresh clears and restarts from active/null",
      async () => {
        await view.button("刷新").click();
        await view.observed(1);
        assert.equal(await view.list.getByRole("listitem").count(), 1);
        const servers = (await fakeLog(area)).filter(
          (entry) => entry.launch === "server",
        );
        assert.equal(servers.length, 2, "a new session uses a new helper");
      },
    );

    await step("P3-08 revoke clears rows and needs a new grant", async () => {
      await view.button("撤回读取权限").click();
      await view.button("允许读取 Codex 会话").waitFor();
      assert.equal(await view.list.count(), 0);
      assert.ok(await until(async () => (await ownedHelpers(area)) === 0));
    });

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
      assert.ok(await until(async () => (await ownedHelpers(area)) === 0));
    });

    await step("P3-11 Quit waits for the idle owned helper", async () => {
      const reopened = catalog(page);
      await answerCodex(app, 1);
      await reopened.button("允许读取 Codex 会话").click();
      await reopened.button("刷新").click();
      await reopened.observed(1);
      // Page 1 has a cursor: the helper stays alive and idle.
      assert.equal(await ownedHelpers(area), 1);
      const eofBefore = (await fakeLog(area)).filter(
        (entry) => entry.eof,
      ).length;
      await app.close();
      quitChecked = true;
      assert.equal(await ownedHelpers(area), 0);
      const eofAfter = (await fakeLog(area)).filter(
        (entry) => entry.eof,
      ).length;
      assert.equal(eofAfter, eofBefore + 1, "Quit ended stdin before exit");
    });
  } finally {
    if (!quitChecked) await app.close();
  }
}

async function verifySynthetic() {
  const area = await prepareArea();
  try {
    await disabledConstruct(area, [], "P3-01 production construct is disabled");
    // A fixture readable by group/other never selects the synthetic construct.
    const loose = join(area.dir, "loose-fixture.json");
    await copyFile(area.fixture, loose);
    await chmod(loose, 0o644);
    await disabledConstruct(
      area,
      [`${syntheticFlag}${loose}`],
      "P3-01 loose fixture stays disabled",
    );
    await syntheticConstruct(area);
  } finally {
    for (const [name, outcome, note] of results)
      console.log(`${outcome} ${name}${note ? ` — ${note}` : ""}`);
    assert.equal(await ownedHelpers(area), 0, "no owned helper left");
    await rm(area.dir, { recursive: true, force: true });
  }
}

/** Strict reader of the private G3 sample (mirrors main's own check). */
async function g3Samples(path: string) {
  try {
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const metadata = await file.stat();
      if (
        !metadata.isFile() ||
        metadata.uid !== process.getuid?.() ||
        (metadata.mode & 0o077) !== 0 ||
        metadata.size > 4096
      )
        return;
      const bytes = Buffer.alloc(4097);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > 4096) return;
      const spec = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
      if (
        spec?.format !== "agent-workbench-codex-g3-sample" ||
        spec.version !== 1 ||
        Object.keys(spec).length !== 4 ||
        typeof spec.projectPath !== "string" ||
        (await realpath(spec.projectPath)) !== spec.projectPath ||
        !Array.isArray(spec.samples)
      )
        return;
      return spec as {
        projectPath: string;
        samples: Array<{
          threadId: string;
          updatedAt: string;
          archived: "yes" | "no";
          kind: "session" | "fork" | "child" | "unknown";
        }>;
      };
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * G3 entry (prepared only). Main independently re-validates the same file
 * and refuses every other project; consent and directory choice are the
 * user's own native actions. Only counts and booleans are printed.
 */
async function verifyG3(specPath: string) {
  const spec = await g3Samples(specPath);
  if (!spec) {
    console.log("G3 未执行。私有样本无效或权限不是仅本人可读。");
    return;
  }
  const codexHome = join(homedir(), ".codex");
  const evidence = join(dirname(specPath), `codex-g3-${Date.now()}`);
  await mkdir(evidence, { mode: 0o700 });
  const before = await captureCodexProfileMetadata(codexHome);
  await writeFile(join(evidence, "before.json"), JSON.stringify(before), {
    mode: 0o600,
  });
  const area = await realpath(await mkdtemp(join(tmpdir(), "workbench-g3-")));
  const userData = join(area, "workbench");
  await mkdir(userData, { mode: 0o700 });
  const fakeArea = {
    dir: area,
    userData,
    home: homedir(),
    codexHome,
    project: spec.projectPath,
    fixture: "",
  };
  const { app, page } = await launch(fakeArea, [`${g3Flag}${specPath}`], {
    hidden: false,
    home: homedir(),
  });
  let found = 0;
  let ambiguous = 0;
  try {
    console.log("请在原生选择框中亲自选择本次获准的项目目录。");
    await createProject(page, spec.projectPath);
    const view = catalog(page);
    await view.enter();
    await view.button("允许读取 Codex 会话").waitFor();
    console.log(
      "请核对 Codex 原生授权框的目录、默认资料目录和组件版本，再亲自决定是否允许。",
    );
    await view.button("允许读取 Codex 会话").click();
    await view.button("刷新").waitFor();
    await view.button("刷新").click();
    let pages = 1;
    await view.observed(pages);
    while (await view.button("加载更多").isVisible()) {
      await view.button("加载更多").click();
      await view.observed(++pages);
    }
    const kinds = {
      session: "会话",
      fork: "分叉",
      child: "子 Agent",
      unknown: "类型未知",
    };
    for (const sample of spec.samples) {
      const rows = view
        .row(
          sample.threadId.slice(0, 8).toLowerCase(),
          sample.archived === "yes" ? "已归档" : "未归档",
        )
        .filter({ has: page.locator(`time[datetime="${sample.updatedAt}"]`) })
        .filter({ has: page.getByText(kinds[sample.kind], { exact: true }) });
      const count = await rows.count();
      if (count === 1) found++;
      else if (count > 1) ambiguous++;
    }
    await view.button("撤回读取权限").click();
    await view.button("允许读取 Codex 会话").waitFor();
  } finally {
    await app.close();
    const after = await captureCodexProfileMetadata(codexHome);
    await writeFile(join(evidence, "after.json"), JSON.stringify(after), {
      mode: 0o600,
    });
    const comparison = compareCodexProfileMetadata(before, after);
    await writeFile(
      join(evidence, "comparison.json"),
      JSON.stringify(comparison),
      {
        mode: 0o600,
      },
    );
    await rm(area, { recursive: true, force: true });
    console.log(
      `G3 样本 ${spec.samples.length} 条：唯一命中 ${found}，短 ID 歧义 ${ambiguous}。资料目录元数据守卫${comparison.pass ? "通过" : "未通过"}，新增 sqlite ${comparison.newSqliteFiles}。`,
    );
    if (!comparison.pass || found !== spec.samples.length) process.exitCode = 1;
  }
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
      await stat(specPath);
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
