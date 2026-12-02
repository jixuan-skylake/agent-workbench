/**
 * Task 3 regressions use public controls and the real local ledger. A
 * one-shot Electron-main fixture delays an existing successful IPC reply to
 * reproduce navigation races without fabricating domain data or extra writes.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import type { IpcMainInvokeEvent } from "electron";
import Database from "better-sqlite3";
import type { ElectronApplication, Locator, Page } from "playwright";

type Handler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
type Gate = { arrived: Promise<boolean>; release: () => void };
type Scenario = "onboarding" | "identity" | "receipt-query" | "project-read";

interface Fixture {
  page: Page;
  app: ElectronApplication;
  profile: string;
  folders: [string, string];
  journal: (page: Page) => Promise<{
    additions: string[];
    seed: (value: string) => Promise<unknown>;
    entries: () => Promise<string[][]>;
    close: () => Promise<void>;
  }>;
  scenario?: Scenario;
}

/** Inspect membership through the public toggle on compact windows. Restore
 * its original visibility so later layout scenarios start independently. */
export async function withMemberInspector(
  page: Page,
  check: (inspector: Locator) => Promise<void>,
) {
  const inspector = page.getByRole("complementary", {
    name: "项目成员",
    exact: true,
    includeHidden: true,
  });
  await inspector.waitFor({ state: "attached" });
  const opened = !(await inspector.isVisible());
  const toggle = page.getByRole("button", { name: /^成员（\d+）$/ });
  if (opened) await toggle.click();
  try {
    await inspector.waitFor();
    await check(inspector);
  } finally {
    if (opened) await toggle.click();
  }
}

function read<T>(profile: string, sql: string): T[] {
  const database = new Database(join(profile, "workbench.sqlite3"), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return database.prepare(sql).all() as T[];
  } finally {
    database.close();
  }
}

async function delayReply(
  app: ElectronApplication,
  channel: string,
  projectId: string,
) {
  await app.evaluate(
    ({ ipcMain }, { channel, projectId }) => {
      const state = globalThis as typeof globalThis & {
        workbenchUITestGate?: Gate;
      };
      // Playwright starts this unpackaged test Electron instance. The private
      // registry allows temporary wrapping of the already installed handler.
      // Forward the exact caller/arguments, then withhold only its real answer.
      const registry = ipcMain as unknown as {
        _invokeHandlers: Map<string, Handler>;
      };
      const original = registry._invokeHandlers.get(channel);
      if (!original) throw new Error("Real Workbench IPC handler missing");
      const arrived = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<void>();
      state.workbenchUITestGate = {
        arrived: arrived.promise,
        release: release.resolve,
      };
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, async (event, ...args: unknown[]) => {
        const input = args[0] as { projectId?: string };
        if (
          input?.projectId !== projectId ||
          (channel.endsWith("addMember") &&
            (args[1] as { recoveryOnly?: boolean })?.recoveryOnly !== true)
        ) {
          return original(event, ...args);
        }
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, original);
        const actual = (await original(event, ...args)) as { ok: boolean };
        arrived.resolve(actual.ok);
        await release.promise;
        return actual;
      });
    },
    { channel, projectId },
  );
  return {
    wait: () =>
      app.evaluate(async () => {
        const state = globalThis as typeof globalThis & {
          workbenchUITestGate: Gate;
        };
        const timer = new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out awaiting the real IPC response")),
            5000,
          ).unref(),
        );
        return Promise.race([state.workbenchUITestGate.arrived, timer]);
      }),
    release: () =>
      app.evaluate(() => {
        const state = globalThis as typeof globalThis & {
          workbenchUITestGate: Gate;
        };
        state.workbenchUITestGate.release();
      }),
  };
}

export async function runReviewChecks({
  page,
  app,
  profile,
  folders,
  journal,
  scenario,
}: Fixture) {
  await page.getByRole("heading", { name: "所有项目", exact: true }).waitFor();
  if (!scenario || scenario === "onboarding") {
    await page
      .getByRole("button", { name: "创建第一个项目", exact: true })
      .click();
    assert.equal(
      await page.getByLabel("项目名称", { exact: true }).count(),
      0,
      "first project must route to register before accepting project draft",
    );
    await page
      .getByText("创建项目需要先登记一个连接。", { exact: true })
      .waitFor();
    const name = page.getByLabel("自定义连接名称（可选）", { exact: true });
    assert.equal(await name.inputValue(), "Codex");
    const provider = page.getByLabel("渠道", { exact: true });
    await provider.selectOption({ label: "Claude Code" });
    assert.equal(await name.inputValue(), "Claude Code");
    await provider.selectOption({ label: "Codex" });
    await page.getByRole("button", { name: "保存连接", exact: true }).click();
    await page.getByLabel("项目名称", { exact: true }).waitFor();
    assert.equal(
      await page.getByLabel("项目名称", { exact: true }).inputValue(),
      "",
    );
    const initial = read<{ name: string }>(
      profile,
      "SELECT name FROM connections",
    );
    assert.deepEqual(initial, [{ name: "Codex" }]);
    console.log(
      "PASS first-project onboarding registers the chosen default Agent before opening a draft",
    );
    if (scenario) return;
  }

  async function register(name: string, channel: string) {
    await page.getByRole("button", { name: "连接", exact: true }).click();
    await page.getByRole("button", { name: "登记连接", exact: true }).click();
    await page
      .getByLabel("渠道", { exact: true })
      .selectOption({ label: channel });
    await page.locator("#connection-name").fill(name);
    await page.getByRole("button", { name: "保存连接", exact: true }).click();
    await page.getByRole("button", { name: "登记连接", exact: true }).waitFor();
  }

  if (scenario === "identity") {
    await register("Codex", "Codex");
  }
  if (!scenario || scenario === "identity") {
    await register("工作连接", "Claude Code");
    await register("工作连接", "Claude Code");
    await register("工作连接", "Codex");
    const entries = read<{ id: string; provider: string }>(
      profile,
      "SELECT id, provider FROM connections WHERE name='工作连接' ORDER BY rowid",
    );
    const second = entries[1];
    assert.ok(second.id);
    const label = `工作连接 · Claude Code · 连接 ${second.id.slice(0, 8)}`;
    const firstLabel = `工作连接 · Claude Code · 连接 ${entries[0].id.slice(0, 8)}`;
    const listed = page.getByRole("list", { name: "已登记连接" });
    const exactLabel = { exact: true };
    const matchingAliases = await listed.getByText(label, exactLabel).count();
    assert.equal(
      matchingAliases,
      1,
      "registration must distinguish identical name and provider",
    );
    await listed.getByText(firstLabel, exactLabel).waitFor();
    await listed.getByText("工作连接 · Codex", exactLabel).waitFor();

    await app.evaluate(({ dialog }, path) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [path],
      });
    }, folders[0]);
    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    await page.getByLabel("项目名称", exactLabel).fill("合成项目甲");
    await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
    await page.getByText(folders[0], exactLabel).waitFor();
    await page
      .getByRole("checkbox", { name: "加入 Codex", exact: true })
      .check();
    await page
      .getByRole("checkbox", { name: `加入 ${firstLabel}`, exact: true })
      .check();
    await page
      .getByRole("radio", { name: "Codex 设为主 Agent", exact: true })
      .check();
    assert.equal(
      await page
        .getByRole("combobox", { name: "Codex 职责", exact: true })
        .count(),
      0,
    );
    await page
      .getByRole("combobox", { name: `${firstLabel} 职责`, exact: true })
      .selectOption({ label: "开发" });
    await page.getByRole("button", { name: "创建项目", exact: true }).click();
    await page.getByLabel("发送给 Codex", exactLabel).waitFor();
    await page.getByRole("button", { name: "添加成员", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "添加项目成员" });
    const select = dialog.getByLabel("选择连接", exactLabel);
    assert.equal(
      await select.getByRole("option", { name: label, exact: true }).count(),
      1,
    );
    await select.selectOption({ label });
    await dialog.getByRole("button", { name: "加入项目", exact: true }).click();
    await page.getByText("已加入项目 · 尚未派工", exactLabel).waitFor();
    await page.getByRole("button", { name: "完成", exact: true }).click();
    await withMemberInspector(page, async (inspector) => {
      await inspector
        .getByRole("button", { name: `${label} · 审查`, exact: true })
        .click();
      assert.equal(
        await page.getByLabel("发送给 Codex", exactLabel).isDisabled(),
        true,
      );
    });
    const members = read<{
      name: string;
      role: string;
      connection_id: string;
      provider: string;
      is_lead: number;
    }>(
      profile,
      "SELECT m.name, m.role, m.connection_id, c.provider, (m.id=p.coordinator_member_id) AS is_lead FROM project_members m JOIN connections c ON c.id=m.connection_id JOIN projects p ON p.id=m.project_id",
    );
    assert.equal(
      members.find(({ role }) => role === "reviewer")?.connection_id,
      second.id,
    );
    assert.equal(
      members.find(({ role }) => role === "implementer")?.connection_id,
      entries[0].id,
    );
    assert.deepEqual(
      members
        .filter(({ is_lead }) => is_lead === 1)
        .map(({ name, provider }) => [name, provider]),
      [["Codex", "codex"]],
    );
    console.log(
      "PASS shared identity labels distinguish same-name connections through real membership and keep the main Agent route",
    );
    if (scenario) return;
  }

  // Use another isolated project with identical success infrastructure. The
  // compatibility selectors let the same race test run against the RED base.
  if (scenario) await register("Codex", "Codex");
  await register("Claude Code", "Claude Code");
  await register("Antigravity", "Antigravity");

  async function create(name: string, path: string, lead: string) {
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [filePath],
      });
    }, path);
    await page.getByRole("button", { name: "新建项目", exact: true }).click();
    await page.getByLabel("项目名称", { exact: true }).fill(name);
    await page.getByRole("button", { name: "选择文件夹", exact: true }).click();
    await page.getByText(path, { exact: true }).waitFor();
    await page
      .getByRole("checkbox", { name: `加入 ${lead}`, exact: true })
      .check();
    await page
      .getByRole("radio", {
        name: new RegExp(`^${lead} 设为主(?:协调者| Agent)$`),
      })
      .check();
    await page.getByRole("button", { name: "创建项目", exact: true }).click();
    await page.getByRole("heading", { name, exact: true }).waitFor();
  }

  if (scenario) await create("合成项目甲", folders[0], "Codex");
  await create("合成项目乙", folders[1], "Antigravity");
  await page.getByRole("button", { name: "合成项目甲", exact: true }).click();
  await page
    .getByRole("heading", { name: "合成项目甲", exact: true })
    .waitFor();
  const capture = await journal(page);
  await page.getByRole("button", { name: "添加成员", exact: true }).click();
  await page
    .getByLabel("选择连接", { exact: true })
    .selectOption({ label: "Claude Code" });
  await page.locator("#member-name").fill("甲项目专属别名");
  await page.getByRole("button", { name: "加入项目", exact: true }).click();
  await page.getByText("已加入项目 · 尚未派工", { exact: true }).waitFor();
  await page.getByRole("button", { name: "完成", exact: true }).click();
  await withMemberInspector(page, async (inspector) => {
    await inspector
      .getByRole("button", {
        name: "甲项目专属别名（Claude Code） · 审查",
        exact: true,
      })
      .waitFor();
  });
  const [submitted] = capture.additions;
  assert.ok(submitted);
  await capture.close();
  const projectId: string = JSON.parse(submitted).command.payload.projectId;
  const receiptId: string = JSON.parse(submitted).command.payload.requestId;
  const durable = () => ({
    receipts: read<{ request_id: string }>(
      profile,
      "SELECT request_id, op, entity_id FROM command_receipts ORDER BY request_id",
    ),
    events: read(
      profile,
      "SELECT seq, request_id, project_id, type FROM events ORDER BY seq",
    ),
  });
  const before = durable();
  assert.equal(
    before.receipts.some(({ request_id }) => request_id === receiptId),
    true,
  );

  for (const [stage, channel] of [
    ["receipt-query", "workbench:addMember"],
    ["project-read", "workbench:getProject"],
  ] as const) {
    if (scenario && stage !== scenario) continue;
    const fixture = await journal(page);
    await fixture.seed(submitted);
    await fixture.close();
    const gate = await delayReply(app, channel, projectId);
    await page.reload();
    assert.equal(
      await gate.wait(),
      true,
      "only a successful real IPC reply is delayed",
    );
    try {
      await page
        .getByRole("button", { name: "合成项目乙", exact: true })
        .click();
      await page
        .getByRole("heading", { name: "合成项目乙", exact: true })
        .waitFor();
    } finally {
      await gate.release();
    }
    await page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    assert.equal(
      await page
        .getByRole("heading", { name: "合成项目乙", exact: true })
        .count(),
      1,
      `${stage}: recovery must preserve the B navigation`,
    );
    assert.equal(
      await page.getByRole("dialog").count(),
      0,
      `${stage}: B must show no recovered A sheet`,
    );
    assert.equal(await page.getByText(/甲项目专属别名/).count(), 0);
    assert.equal(
      await page
        .getByLabel(/^发送给 Antigravity(?: · 主协调者)?$/)
        .isDisabled(),
      true,
    );
    const checked = await journal(page);
    assert.equal(
      (await checked.entries()).some(
        ([key]) => key === "agent-workbench.pending-command",
      ),
      false,
    );
    await checked.close();
    assert.deepEqual(durable(), before);
    assert.deepEqual(
      read(
        profile,
        "SELECT p.name AS project FROM project_members m JOIN projects p ON m.project_id=p.id WHERE m.name='甲项目专属别名'",
      ),
      [{ project: "合成项目甲" }],
    );
    console.log(
      `PASS ${stage} holds a real A reply while B opens without cross-project receipt or extra write`,
    );
  }
}
