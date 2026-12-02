/**
 * Interrupt a real, test-owned macOS Electron utility process while a public
 * write is pending. The persisted renderer journal is observed read-only.
 * Restart with the same synthetic profile and prove no automatic write occurs.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { ElectronApplication, Page } from "playwright";

interface ProcessIdentity {
  pid: number;
  parent: number;
  started: string;
  command: string;
  state: string;
}

interface RecoveryFixture {
  launch: () => Promise<{ app: ElectronApplication; page: Page }>;
  close: () => Promise<void>;
  counts: () => number[];
  journal: (page: Page) => Promise<{
    additions: string[];
    entries: () => Promise<string[][]>;
    close: () => Promise<void>;
  }>;
  capture: (page: Page) => Promise<unknown>;
  profile: string;
  pendingKey: string;
}

/** Fail closed if process ancestry or start identity cannot be read. */
function processIdentity(pid: number): ProcessIdentity | undefined {
  let line: string;
  try {
    line = execFileSync(
      "/bin/ps",
      ["-ww", "-p", String(pid), "-o", "ppid=,state=,lstart=,command="],
      { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C" } },
    ).trim();
  } catch (error) {
    const result = error as {
      status?: number;
      stdout?: string;
      stderr?: string;
    };
    // macOS ps reports an absent PID with status 1 and no output. Diagnostic
    // output means the observation failed and cannot establish an exit.
    if (result.status === 1 && result.stdout === "" && result.stderr === "") {
      return undefined;
    }
    throw error;
  }
  const fields = /^(\d+)\s+(\S+)\s+(.{24})\s+(.+)$/.exec(line);
  assert.ok(fields, "expected macOS process identity fields");
  return {
    pid,
    parent: Number(fields[1]),
    state: fields[2],
    started: fields[3],
    command: fields[4],
  };
}

function matchesIdentity(actual: ProcessIdentity, expected: ProcessIdentity) {
  return (
    actual.pid === expected.pid &&
    actual.parent === expected.parent &&
    actual.started === expected.started &&
    actual.command === expected.command
  );
}

function sameProcess(expected: ProcessIdentity) {
  const actual = processIdentity(expected.pid);
  if (actual && matchesIdentity(actual, expected)) {
    return actual;
  }
}

/** The read-only exit watch ignores mutable ancestry and command lines. */
export function hasExited(
  expected: ProcessIdentity,
  observe: typeof processIdentity = processIdentity,
) {
  const actual = observe(expected.pid);
  if (!actual) return true;
  assert.equal(actual.pid, expected.pid, "exit probe returned a different PID");
  assert.ok(
    Number.isFinite(Date.parse(actual.started)) &&
      Number.isFinite(Date.parse(expected.started)),
    "exit probe could not verify process birth",
  );
  // ps has second resolution. An ambiguous same-second reuse still waits.
  return actual.started !== expected.started;
}

/** Match the macOS Electron Helper and its Node utility service arguments. */
function isNodeUtility({ command }: ProcessIdentity) {
  return (
    /\/Electron Helper --type=utility(?: |$)/.test(command) &&
    / --utility-sub-type=node\.mojom\.NodeService(?: |$)/.test(command)
  );
}

/** Hold the exact launched app and utility identities across failure cleanup. */
function signalWorker(
  main: ProcessIdentity,
  worker: ProcessIdentity,
  signal: "SIGSTOP" | "SIGCONT" | "SIGKILL",
) {
  assert.ok(
    sameProcess(main),
    "the launched Electron main must still own the worker",
  );
  const actual = sameProcess(worker);
  assert.ok(actual, "the identified utility must still be alive");
  assert.equal(actual.parent, main.pid);
  assert.ok(isNodeUtility(actual), "expected an Electron Node utility");
  process.kill(actual.pid, signal);
}

export async function waitUntil(observe: () => boolean, message: string) {
  const until = performance.now() + 2500;
  while (!observe()) {
    assert.ok(performance.now() < until, message);
    await delay(50);
  }
}

/** Verify the runner's private profile, sandbox, and exact utility service. */
export async function identifyOwnedElectron(
  app: ElectronApplication,
  profile: string,
) {
  const parent = app.process().pid;
  assert.ok(parent);
  const observed = await app.evaluate(({ app, BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0];
    const renderer = window.webContents.getOSProcessId();
    const metrics = app.getAppMetrics();
    return {
      profile: app.getPath("userData"),
      hidden: !window.isVisible(),
      sandbox: metrics.find(({ pid }) => pid === renderer)?.sandboxed,
      noSandbox: app.commandLine.hasSwitch("no-sandbox"),
      workers: metrics
        .filter(
          ({ type, name }) =>
            type === "Utility" && name === "Agent Workbench local coordinator",
        )
        .map(({ pid }) => pid),
    };
  });
  assert.deepEqual(
    [observed.profile, observed.hidden, observed.sandbox, observed.noSandbox],
    [profile, true, true, false],
  );
  assert.equal(observed.workers.length, 1);
  const main = processIdentity(parent);
  const worker = processIdentity(observed.workers[0]);
  assert.ok(main && worker);
  assert.equal(main.parent, process.pid, "must be the runner's Electron child");
  assert.equal(worker.parent, main.pid);
  assert.ok(isNodeUtility(worker), "expected an Electron Node utility");
  return { main, worker };
}

export async function runWorkerRecovery(fixture: RecoveryFixture) {
  assert.equal(
    process.platform,
    "darwin",
    "this utility interruption gate runs on macOS",
  );
  const { page, app } = await fixture.launch();
  const exact = { exact: true };
  await page.getByRole("heading", { name: "所有项目", ...exact }).waitFor();
  await page.getByRole("button", { name: "连接", ...exact }).click();
  await page.getByRole("button", { name: "登记连接", ...exact }).click();
  const label = page.getByLabel("自定义连接名称（可选）", exact);
  const name = "中断时待确认的合成连接";
  await label.fill(name);
  const { main, worker } = await identifyOwnedElectron(app, fixture.profile);
  const before = fixture.counts();
  assert.deepEqual(before, [0, 0, 0, 0, 0]);
  const journal = await fixture.journal(page);
  const readPending = async (view: typeof journal) =>
    (await view.entries()).find(([key]) => key === fixture.pendingKey)?.[1];
  let original: string | undefined;
  try {
    signalWorker(main, worker, "SIGSTOP");
    await waitUntil(
      () => sameProcess(worker)?.state.startsWith("T") === true,
      "the private utility did not stop",
    );
    await page.getByRole("button", { name: "保存连接", ...exact }).click();
    await page.getByText("正在确认本地操作…", exact).waitFor();
    original = await readPending(journal);
    assert.ok(original, "public submission must persist the recovery journal");
    assert.deepEqual(journal.additions, [original]);
    const pending = JSON.parse(original) as {
      command: { payload: { name: string; requestId: string } };
    };
    assert.equal(pending.command.payload.name, name);
    assert.match(pending.command.payload.requestId, /^[\da-f-]{36}$/i);
    signalWorker(main, worker, "SIGKILL");
    await waitUntil(
      () => hasExited(worker),
      "the interrupted utility did not exit",
    );
    await page
      .locator(".recovery-notice")
      .getByRole("alert")
      .filter({ hasText: "操作结果未知" })
      .waitFor();
    assert.equal(await label.inputValue(), name);
    assert.equal(await label.isDisabled(), true);
    assert.equal(await readPending(journal), original);
    assert.deepEqual(fixture.counts(), before);
  } finally {
    try {
      // On an assertion failure, resume only our still-stopped worker so the
      // normal Electron close path can drain it. A reused PID is never signalled.
      if (sameProcess(worker)?.state.startsWith("T")) {
        signalWorker(main, worker, "SIGCONT");
      }
    } finally {
      try {
        await journal.close();
      } finally {
        await fixture.close();
      }
    }
  }
  await waitUntil(
    () => hasExited(main),
    "the original Electron main did not exit",
  );

  const resumed = await fixture.launch();
  await resumed.page
    .getByText("未找到已提交记录，本次未重做操作", exact)
    .waitFor();
  const restarted = await identifyOwnedElectron(resumed.app, fixture.profile);
  assert.equal(matchesIdentity(restarted.main, main), false);
  assert.equal(matchesIdentity(restarted.worker, worker), false);
  const recovered = await fixture.journal(resumed.page);
  try {
    assert.equal(
      await readPending(recovered),
      original,
      "restart must retain the exact original journal",
    );
    const create = resumed.page.getByRole("button", {
      name: "新建项目",
      ...exact,
    });
    assert.equal(await create.isDisabled(), true);
    assert.deepEqual(
      fixture.counts(),
      before,
      "receipt miss must write no entity, event, or receipt",
    );
    await fixture.capture(resumed.page);
    await resumed.page
      .getByRole("button", { name: "清除待确认记录", ...exact })
      .click();
    assert.equal(await readPending(recovered), undefined);
    assert.equal(await create.isEnabled(), true);
    assert.deepEqual(fixture.counts(), before);
  } finally {
    try {
      await recovered.close();
    } finally {
      await fixture.close();
    }
  }
  await waitUntil(
    () => hasExited(restarted.main),
    "the restarted main did not exit",
  );
  await waitUntil(
    () => hasExited(restarted.worker),
    "the restarted utility did not exit",
  );
  console.log(
    "PASS owned utility interrupted during a real UI write, restart only queries the missing receipt, SQLite stays unchanged",
  );
}
