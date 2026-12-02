/**
 * Mac root acceptance against the built app's public controls and main-only
 * comparison. The automated path owns an empty home, project and Electron
 * profile. Only a private, explicit manual run can use the actual local SDK.
 */
import assert from "node:assert/strict";
import { constants } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BaseWindow, MessageBoxOptions } from "electron";
import {
  _electron as electron,
  type ElectronApplication,
  type Page,
} from "playwright";
import { isCatalogUuid } from "../../src/shared/catalog.ts";
import type { CatalogRootMatch } from "../../src/catalog/catalog.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const electronPath: string = createRequire(import.meta.url)("electron");
const first = {
  expectedUuid: "a1111111-0000-4000-8000-111111111111",
  expectedUpdatedAt: "2026-12-02T06:00:00.000Z",
  expectedArchived: "yes",
} as const;
const second = {
  expectedUuid: "b2222222-0000-4000-8000-222222222222",
  expectedUpdatedAt: "2026-12-02T07:00:00.000Z",
  expectedArchived: "no",
} as const;
const miss = { matched: false, count: 0 };
const hit = { matched: true, count: 1 };
const projectName = "会话目录验收项目";
const source = "claude-code";

interface Sample {
  expectedUuid: string;
  expectedUpdatedAt: string | null;
  expectedArchived?: "yes" | "no" | "unknown";
}

interface ManualSample extends Sample {
  projectPath: string;
}

/** Read only the explicitly supplied private sample file. Never print its
 * contents, paths or parsing errors. Manual native consent is still required.
 */
async function manualSample(): Promise<ManualSample | undefined> {
  const config = process.env.WORKBENCH_CATALOG_REAL_CONFIG;
  if (!config || !isAbsolute(config)) return;
  if (
    Object.hasOwn(process.env, "CLAUDE_CONFIG_DIR") ||
    Object.hasOwn(process.env, "CLAUDE_CODE_PROJECT_DIR_NAME") ||
    // Playwright protocol/API debug output can include arguments to evaluate.
    ["DEBUG", "PWDEBUG"].some((name) => Object.hasOwn(process.env, name))
  )
    return;
  try {
    const file = await open(
      config,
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
      // Read a fixed maximum even if the file changes after the stat.
      const bytes = Buffer.alloc(4097);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead > 4096) return;
      const sample = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
      if (
        sample?.sdkClassificationApproved !== true ||
        typeof sample.projectPath !== "string" ||
        !isAbsolute(sample.projectPath) ||
        !isCatalogUuid(sample.expectedUuid) ||
        (sample.expectedUpdatedAt !== null &&
          (typeof sample.expectedUpdatedAt !== "string" ||
            new Date(sample.expectedUpdatedAt).toISOString() !==
              sample.expectedUpdatedAt)) ||
        (sample.expectedArchived !== undefined &&
          !["yes", "no", "unknown"].includes(sample.expectedArchived))
      )
        return;
      return {
        projectPath: await realpath(sample.projectPath),
        expectedUuid: sample.expectedUuid,
        expectedUpdatedAt: sample.expectedUpdatedAt,
        expectedArchived: sample.expectedArchived,
      };
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

type MatchApp = {
  matchCatalogRoot?: (
    viewId: string,
    source: string,
    expectedUuid: string,
  ) => CatalogRootMatch;
};

/** Full provider UUIDs enter only this main evaluation, never a Page call. */
function match(app: ElectronApplication, viewId: string, expectedUuid: string) {
  return app.evaluate(
    ({ app }, input) => {
      const host = app as MatchApp;
      if (typeof host.matchCatalogRoot !== "function")
        throw new Error("The isolated main comparison is unavailable.");
      return host.matchCatalogRoot(
        input.viewId,
        input.source,
        input.expectedUuid,
      );
    },
    { viewId, source, expectedUuid },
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

async function openCatalog(page: Page) {
  const views = page.getByRole("navigation", { name: "项目视图" });
  await views.getByRole("button", { name: "会话", exact: true }).click();
  const region = page.getByRole("region", { name: "会话目录", exact: true });
  const claude = region.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Claude Code", exact: true }),
  });
  const button = (name: string) =>
    claude.getByRole("button", { name, exact: true });
  const grant = button("允许读取根会话");
  await grant.waitFor();
  const viewId = await region.getAttribute("data-catalog-view-id");
  assert.ok(isCatalogUuid(viewId), "The visible catalog has its own view ID.");
  return {
    viewId,
    grant,
    refresh: button("刷新"),
    more: button("加载更多"),
    revoke: button("撤回读取权限"),
    roots: claude.getByRole("list", { name: "已加载的根会话", exact: true }),
    pageObserved: (pageNumber: number) =>
      claude.getByText(new RegExp(`已观察 ${pageNumber} 页、`)).waitFor(),
    leave: () =>
      views.getByRole("button", { name: "主会话", exact: true }).click(),
  };
}

async function projectedRoot(
  page: Page,
  view: Awaited<ReturnType<typeof openCatalog>>,
  sample: Sample,
) {
  // The renderer receives only the projected prefix and time. Check they
  // identify a single displayed row as well as running the main comparison.
  const prefix = sample.expectedUuid.slice(0, 8).toLowerCase();
  const labels = page.getByText(new RegExp(`^${prefix} · [0-9]+$`));
  const rows = view.roots.getByRole("button").filter({ has: labels });
  const updatedAt = sample.expectedUpdatedAt;
  const matching = rows.filter(
    updatedAt === null
      ? { hasText: "更新时间未知" }
      : { has: page.locator(`time[datetime="${updatedAt}"]`) },
  );
  assert.equal(
    await matching.count(),
    1,
    "Expected one matching visible label and time.",
  );
  if (sample.expectedArchived) {
    const labels = { yes: "已归档", no: "未归档", unknown: "归档未知" };
    assert.equal(
      await matching
        .getByText(labels[sample.expectedArchived], { exact: true })
        .count(),
      1,
    );
  }
  return matching;
}

/** Replace only this fixture's catalog utility with a closed IPC responder.
 * Main, coordinator, preload, UI, page validation and utility exit stay real.
 * This never invokes the actual SDK and cannot select a production project.
 */
async function installSyntheticTransport(
  app: ElectronApplication,
  area: string,
  projectPath: string,
) {
  const worker = join(area, "catalog-fixture.cjs");
  await writeFile(
    worker,
    `
    const first = ${JSON.stringify(first)};
    const second = ${JSON.stringify(second)};
    const root = ${JSON.stringify(projectPath)};
    let id;
    process.parentPort.on("message", ({ data }) => {
      if (id) {
        process.exit(data.id === id && data.finish === true ? 0 : 2);
      }
      if (data.root !== root || data.limit !== 25 ||
          (data.offset !== 0 && data.offset !== 25)) process.exit(2);
      id = data.id;
      const sample = data.offset === 0 ? first : second;
      process.parentPort.postMessage({
        id, ok: true, rawCount: data.offset === 0 ? 25 : 1,
        excluded: data.offset === 0 ? 24 : 0,
        rows: [{ uuid: sample.expectedUuid, updatedAt: sample.expectedUpdatedAt,
                 archived: sample.expectedArchived }],
      });
    });
    `,
    { mode: 0o600 },
  );
  await app.evaluate(
    async ({ app, dialog, utilityProcess }, paths) => {
      void app.dock?.hide();
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [paths.projectPath],
      });
      // Both identities must name fixtures before replying to the native grant.
      dialog.showMessageBox = async (
        _window: BaseWindow | MessageBoxOptions,
        options?: MessageBoxOptions,
      ) => ({
        response:
          options?.detail?.includes(`项目目录：${paths.projectPath}\n`) &&
          options.detail.includes(
            `本机默认 Claude 历史目录：${paths.profile}\n`,
          )
            ? 1
            : 0,
        checkboxChecked: false,
      });
      const fork = utilityProcess.fork.bind(utilityProcess);
      utilityProcess.fork = (entry, args, options) => {
        if (entry !== paths.actualWorker) return fork(entry, args, options);
        const env = options?.env as Record<string, string> | undefined;
        if (env?.CLAUDE_CONFIG_DIR !== paths.profile)
          throw new Error("Unexpected fixture source profile.");
        return fork(paths.worker, args, options);
      };
    },
    {
      worker,
      projectPath,
      profile: join(area, "home/.claude"),
      actualWorker: join(root, "dist/catalog/claude-worker.cjs"),
    },
  );
}

async function knownRootVisibleAfterGrant(
  app: ElectronApplication,
  page: Page,
  projectPath: string,
  manual?: Sample,
) {
  await createProject(page, projectPath);
  const current = await openCatalog(page);
  const sample = manual ?? first;
  assert.deepEqual(await match(app, current.viewId, sample.expectedUuid), miss);
  if (manual)
    console.log("请核对原生授权框的项目及 SDK 分类范围，再亲自决定是否允许。");
  await current.grant.click();
  await current.refresh.click();
  let pageNumber = 1;
  await current.pageObserved(pageNumber);
  let found = await match(app, current.viewId, sample.expectedUuid);
  while (manual && !found.matched && (await current.more.isVisible())) {
    await current.more.click();
    await current.pageObserved(++pageNumber);
    found = await match(app, current.viewId, sample.expectedUuid);
  }
  assert.deepEqual(found, hit);
  const row = await projectedRoot(page, current, sample);
  await row.click();
  assert.equal(await row.getAttribute("aria-pressed"), "true");
  if (!manual) {
    assert.deepEqual(
      await match(app, current.viewId, "a1111111-0000-4000-8000-111111111112"),
      miss,
    );
    await current.more.click();
    await current.pageObserved(2);
    await projectedRoot(page, current, second);
    assert.equal(await current.roots.getByRole("button").count(), 2);
    assert.deepEqual(await match(app, current.viewId, first.expectedUuid), hit);
    assert.deepEqual(
      await match(app, current.viewId, second.expectedUuid),
      hit,
    );
  }
  await current.revoke.click();
  await current.grant.waitFor();
  await current.roots.waitFor({ state: "hidden" });
  assert.deepEqual(await match(app, current.viewId, sample.expectedUuid), miss);
  if (!manual) {
    // Exercise navigation against an active successful publication, distinct
    // from the already revoked view above.
    await current.grant.click();
    await current.refresh.click();
    await current.pageObserved(1);
    assert.deepEqual(await match(app, current.viewId, first.expectedUuid), hit);
    await current.leave();
    await page.getByLabel("发送给 Codex", { exact: true }).waitFor();
    assert.equal(
      await page.getByLabel("发送给 Codex", { exact: true }).isDisabled(),
      true,
    );
    const reopened = await openCatalog(page);
    assert.notEqual(reopened.viewId, current.viewId);
    assert.deepEqual(
      await match(app, current.viewId, first.expectedUuid),
      miss,
    );
    assert.deepEqual(
      await match(app, reopened.viewId, first.expectedUuid),
      miss,
    );
    await reopened.grant.click();
    await reopened.refresh.click();
    await reopened.pageObserved(1);
    assert.deepEqual(
      await match(app, reopened.viewId, first.expectedUuid),
      hit,
    );
    await page.reload();
    assert.deepEqual(
      await match(app, reopened.viewId, first.expectedUuid),
      miss,
    );
  } else {
    await current.leave();
  }
}

async function verifyMac(manual?: ManualSample) {
  const area = await realpath(
    await mkdtemp(join(tmpdir(), "workbench-catalog-roots-")),
  );
  const userData = join(area, "workbench");
  const home = manual ? homedir() : join(area, "home");
  const projectPath = manual?.projectPath ?? join(area, "synthetic-project");
  let app: ElectronApplication | undefined;
  try {
    await mkdir(userData, { mode: 0o700 });
    if (!manual) {
      await mkdir(join(home, ".claude"), { mode: 0o700, recursive: true });
      await mkdir(projectPath, { mode: 0o700 });
    }
    app = await electron.launch({
      executablePath: electronPath,
      args: [
        root,
        `--workbench-test-user-data=${userData}`,
        ...(!manual ? ["--workbench-test-hidden"] : []),
      ],
      cwd: root,
      env: { HOME: home, NODE_ENV: "test" },
      chromiumSandbox: true,
      timeout: 20_000,
    });
    const page = await app.firstWindow({ timeout: 10_000 });
    page.setDefaultTimeout(manual ? 120_000 : 6_000);
    await page.waitForFunction(
      () => document.getElementById("startup-status")?.textContent === "",
    );
    assert.deepEqual(
      await app.evaluate(({ app }) => ({
        present: "matchCatalogRoot" in app,
        type: typeof (app as MatchApp).matchCatalogRoot,
      })),
      { present: true, type: "function" },
      "knownRootVisibleAfterGrant needs the private main comparison",
    );
    if (!manual) await installSyntheticTransport(app, area, projectPath);
    else console.log("请选择本次已批准的项目目录。");
    await knownRootVisibleAfterGrant(app, page, projectPath, manual);
    console.log(
      manual
        ? "原端已知根命中 1，核对了短标签和更新时间，撤权后命中 0。新增根、父子关系、运行态未验。"
        : "PASS knownRootVisibleAfterGrant: synthetic paging, selection, F0 recipient, revoke, reopen and reload",
    );
    if (manual)
      console.log(
        manual.expectedArchived ? "本样本归档状态已对照。" : "归档状态未对照。",
      );
  } finally {
    try {
      await app?.close();
    } finally {
      await rm(area, { recursive: true, force: true });
    }
  }
}

const mode = process.argv.slice(2);
if (mode.length > 1 || (mode.length === 1 && mode[0] !== "--real")) {
  console.error("用法为 npm run test:catalog:mac，可加 -- --real。");
  process.exitCode = 2;
} else if (process.platform !== "darwin") {
  console.log("当前平台跳过 Mac 目录测试。真实验收未执行。");
} else if (mode[0] === "--real") {
  const manual = process.env.CI ? undefined : await manualSample();
  if (!manual) {
    console.log(
      "真实验收未执行。缺少有效的私有对照、当次范围同意或默认来源条件。",
    );
  } else {
    try {
      await verifyMac(manual);
    } catch {
      // Playwright assertion traces can contain private paths or display labels.
      console.error("真实验收未通过。请核对本次原生操作与会话目录的可见状态。");
      process.exitCode = 1;
    }
  }
} else {
  console.log("真实验收未执行。本次只测试独立合成目录。");
  await verifyMac();
}
