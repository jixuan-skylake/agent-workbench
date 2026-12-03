/**
 * Main-process Codex catalog wiring (P3), testable without Electron. The
 * selector is pure; planning reads the local test records and construct
 * inputs and claims a launch on disk. The synthetic launcher writes its
 * owned-child journal.
 *
 * Responsibility and boundaries:
 * - Decide which of three constructs this launch may build:
 *   - "off" (production and every launch that is not explicitly eligible):
 *     the Codex client exists only for the Quit barrier, stays disabled and is
 *     not wired into the bridge, so Codex shows a fixed "disabled" state and
 *     no process, profile lookup or consent can happen.
 *   - "synthetic" (G2 tests only): the frozen P3 fake helper, run with
 *     process.execPath. Component identity is faked on purpose, which is why
 *     this construct is reachable only inside the strict gate below.
 *   - "g3-candidate" (prepared, reviewed G3 entry; never run by this package):
 *     the real pinned component and default profile with the unchanged
 *     identity gate (an UNKNOWN old-image guard still refuses), restricted to
 *     the single project named by the private sample file that the runner
 *     bound by SHA-256, and every grant still needs the native answer.
 * - The strict gate is: not packaged, NODE_ENV=test, exactly one test userData
 *   argument naming the absolute userData main actually uses, exactly one
 *   construct (synthetic: one fixture flag; G3: one sample flag plus one
 *   SHA-256 flag), and exactly one run and one launch identifier. Any doubt
 *   yields "off". The fixture may name the synthetic paths described below.
 *   Renderer, IPC, fixture and sample cannot choose a real profile, command
 *   or executable code.
 * - Per-run test-instance binding, shared by both constructs (review I4):
 *   before any adapter exists, verifyCodexTestRun checks that the area (the
 *   userData's parent) and the userData are owner-only (0700) canonical real
 *   directories of the current uid (links are refused before anything is
 *   resolved), that the trusted runner's 0600 run record in the area names
 *   the same runId as the command line and the device/inode of exactly these
 *   two directories, and then claims this launchId once with an exclusive
 *   marker file. A stale area, a missing or foreign record, a replaced
 *   directory or a replayed launch is refused. This isolates one local test
 *   run and each launch in it; it is not a read authorization, never part of
 *   the G3 sample, does not replace the native consent, and does not defend
 *   against another process of the same user forging the record.
 * - Synthetic inputs: the 0600 fixture names the synthetic home, simulated
 *   app root and simulated executable. The executable is a plain file whose
 *   size the faked component records. To choose executable code, main reads
 *   the repository's frozen helper source, requires its
 *   pinned SHA-256 and hands those exact bytes to Node with -e, so replacing
 *   the file afterwards changes nothing that runs. Main does read these
 *   files (fixture, run record, helper source, sample); it never reads the
 *   synthetic profile's contents.
 * - Owned exit evidence (review I5): the synthetic launcher journals, per
 *   launch, a construct line and each child's spawn and single terminal event
 *   (the parent's real `exit`, or spawn-error only when no PID ever existed),
 *   numbered without gaps. Its listener is attached before the client's, so
 *   the line is written before the client can release admission. A failed
 *   journal write is counted in the live health snapshot and a ".failed"
 *   sentinel is attempted beside the journal. Failure does not interrupt
 *   the existing cleanup path, and the acceptance requires exit evidence.
 * - The consent wording for the Codex-only native sheet lives here so the
 *   approved disclosures can be asserted word by word.
 * - closeOwnedCatalogProcesses composes the existing two-utility barrier with
 *   the Codex client so Quit completes only after every owned process
 *   actually exited; the Claude module is reused unchanged.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, constants, writeFileSync } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type {
  CodexBoundScope,
  CodexScopedPage,
  ProjectScope,
  SourcePreparation,
} from "../catalog/catalog.js";
import {
  CODEX_COMPONENT,
  createCodexSystem,
  type CodexComponent,
  type CodexSystem,
} from "../catalog/codex-binary.js";
import { isCatalogUuid, type CatalogFailureReason } from "../shared/catalog.js";
import type { Result } from "../shared/contracts.js";
import type { CodexCatalogSourceAdapter } from "./catalog-ports.js";
import { closeCatalogUtilities } from "./claude-catalog-client.js";
import type { CodexClientOptions } from "./codex-catalog-client.js";
import {
  parseStrictJson,
  readCodexG3Spec,
  type BoundCodexG3Spec,
} from "./codex-g3-sample.js";

/** main's existing test userData argument (value: absolute directory). */
export const TEST_USER_DATA_FLAG = "--workbench-test-user-data=";
/** Value: absolute path of the 0600 synthetic fixture JSON in the area. */
export const CODEX_SYNTHETIC_FLAG = "--workbench-test-codex-synthetic=";
/** Value: absolute path of the private G3 sample file (exactly 0600). */
export const CODEX_G3_SPEC_FLAG = "--workbench-test-codex-g3-spec=";
/** Value: lowercase SHA-256 of the sample bytes the runner validated. */
export const CODEX_G3_SHA256_FLAG = "--workbench-test-codex-g3-sha256=";
/** Value: lowercase runId from the runner's record in the area. */
export const CODEX_TEST_RUN_FLAG = "--workbench-test-codex-run=";
/** Value: a fresh lowercase launchId for this launch only. */
export const CODEX_TEST_LAUNCH_FLAG = "--workbench-test-codex-launch=";
/** The trusted runner's record in the area (see tests/ui/codex-test-run.ts). */
export const CODEX_TEST_RUN_RECORD = "codex-test-run.json";
/** The synthetic journal file name in the area. */
export const CODEX_OWNED_JOURNAL = "codex-owned-children.jsonl";

/**
 * SHA-256 of tests/fixtures/fake-codex-catalog-helper.mjs. The synthetic
 * construct runs only bytes with exactly this hash; a unit test keeps the
 * value equal to the file.
 */
export const SYNTHETIC_HELPER_SHA256 =
  "628ec6a9c63787557e7737bb4facf9071805f5944df3bdf93d857647556a0b60";

const maxRecordBytes = 4096;
const maxHelperBytes = 64 * 1024;
const sha256Pattern = /^[0-9a-f]{64}$/;

/** Fields shared by both enabled constructs: where, and which run/launch. */
interface BoundInstance {
  area: string;
  userData: string;
  runId: string;
  launchId: string;
}

export type CodexCatalogMode =
  | { kind: "off" }
  | ({ kind: "synthetic"; fixturePath: string } & BoundInstance)
  | ({
      kind: "g3-candidate";
      specPath: string;
      specSha256: string;
    } & BoundInstance);

type EnabledMode = Exclude<CodexCatalogMode, { kind: "off" }>;

const off: CodexCatalogMode = Object.freeze({ kind: "off" });

/** Absolute, already normalized (no "..", "." or trailing "/"), not "/". */
function isPlainAbsolute(value: string): boolean {
  return (
    value.length > 1 &&
    isAbsolute(value) &&
    normalize(value) === value &&
    !value.endsWith("/")
  );
}

function strictlyInside(child: string, parent: string): boolean {
  return child.startsWith(`${parent}/`);
}

const lowerUuid = (value: string) =>
  isCatalogUuid(value) && value === value.toLowerCase();

/**
 * Select the construct. `testUserData` is the value main parsed only for
 * unpackaged NODE_ENV=test launches; the gate inputs are re-checked here and
 * the raw argv must carry exactly one userData argument with that value, so
 * a second, ignored userData argument cannot sit beside the one main used.
 */
export function selectCodexCatalogMode(input: {
  isPackaged: boolean;
  nodeEnv: string | undefined;
  testUserData: string | undefined;
  argv: readonly string[];
}): CodexCatalogMode {
  const { isPackaged, nodeEnv, testUserData, argv } = input;
  const values = (prefix: string) =>
    argv
      .filter((arg) => arg.startsWith(prefix))
      .map((arg) => arg.slice(prefix.length));
  const userDataArgs = values(TEST_USER_DATA_FLAG);
  if (
    isPackaged ||
    nodeEnv !== "test" ||
    testUserData === undefined ||
    !isPlainAbsolute(testUserData) ||
    userDataArgs.length !== 1 ||
    userDataArgs[0] !== testUserData
  )
    return off;
  const area = dirname(testUserData);
  const runs = values(CODEX_TEST_RUN_FLAG);
  const launches = values(CODEX_TEST_LAUNCH_FLAG);
  if (
    area === "/" ||
    runs.length !== 1 ||
    launches.length !== 1 ||
    !lowerUuid(runs[0]!) ||
    !lowerUuid(launches[0]!) ||
    runs[0] === launches[0]
  )
    return off;
  const instance: BoundInstance = {
    area,
    userData: testUserData,
    runId: runs[0]!,
    launchId: launches[0]!,
  };
  const synthetic = values(CODEX_SYNTHETIC_FLAG);
  const spec = values(CODEX_G3_SPEC_FLAG);
  const sha = values(CODEX_G3_SHA256_FLAG);
  if (synthetic.length === 1 && spec.length === 0 && sha.length === 0) {
    // The fixture sits directly in the area.
    const fixturePath = synthetic[0]!;
    return isPlainAbsolute(fixturePath) && dirname(fixturePath) === area
      ? { kind: "synthetic", fixturePath, ...instance }
      : off;
  }
  if (synthetic.length === 0 && spec.length === 1 && sha.length === 1) {
    const specPath = spec[0]!;
    const specSha256 = sha[0]!;
    return isPlainAbsolute(specPath) && sha256Pattern.test(specSha256)
      ? { kind: "g3-candidate", specPath, specSha256, ...instance }
      : off;
  }
  return off;
}

/**
 * A real directory of the current uid, exactly 0700, already canonical. The
 * lstat checks run first, so a link is refused before realpath could follow
 * it.
 */
async function privateDirectory(path: string): Promise<boolean> {
  try {
    const metadata = await lstat(path);
    if (
      metadata.isSymbolicLink() ||
      !metadata.isDirectory() ||
      metadata.uid !== process.getuid?.() ||
      (metadata.mode & 0o7777) !== 0o700
    )
      return false;
    return (await realpath(path)) === path;
  } catch {
    return false;
  }
}

/**
 * Read a small owner-only regular file of the current uid without following
 * a link (exactly 0600 when `exactMode`). Returns the bytes or undefined
 * (never an error text, path or content) for any doubt, including growth
 * after stat.
 */
async function readPrivateBytes(
  path: string,
  limit: number,
  exactMode: boolean,
): Promise<Buffer | undefined> {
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
        (exactMode && (metadata.mode & 0o7777) !== 0o600) ||
        metadata.size > limit
      )
        return undefined;
      const bytes = Buffer.alloc(limit + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return bytesRead > limit ? undefined : bytes.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

/** Own enumerable data fields exactly equal to `keys` (plain/null object). */
function exactRecord(
  input: unknown,
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (input === null || typeof input !== "object" || Array.isArray(input))
    return undefined;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const own = Object.keys(input);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key)))
    return undefined;
  return input as Record<string, unknown>;
}

/** Strict JSON of an exactly-0600 private file, or undefined. */
async function readPrivateJson(path: string): Promise<unknown> {
  const bytes = await readPrivateBytes(path, maxRecordBytes, true);
  if (!bytes) return undefined;
  try {
    return parseStrictJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return undefined;
  }
}

/** Device and inode (decimal strings) recorded for one directory. */
function sameIdentity(
  recorded: unknown,
  actual: { dev: bigint; ino: bigint },
): boolean {
  const identity = exactRecord(recorded, ["dev", "ino"]);
  return (
    identity !== undefined &&
    identity.dev === String(actual.dev) &&
    identity.ino === String(actual.ino)
  );
}

/**
 * The shared per-run gate (see the header). Called by planCodexConstruct
 * before fixture, helper or sample reads. The last step is exclusive creation
 * and writing of the claim marker. A failed marker write may leave the created
 * file, and later construct validation can refuse a launch already claimed.
 */
export async function verifyCodexTestRun(mode: EnabledMode): Promise<boolean> {
  const { area, userData, runId, launchId } = mode;
  if (!isPlainAbsolute(area) || dirname(userData) !== area) return false;
  let home: string | undefined;
  try {
    home = await realpath(homedir());
  } catch {
    home = undefined;
  }
  if (area === homedir() || area === home) return false;
  if (!(await privateDirectory(area)) || !(await privateDirectory(userData)))
    return false;
  const record = exactRecord(
    await readPrivateJson(join(area, CODEX_TEST_RUN_RECORD)),
    ["format", "version", "runId", "area", "userData"],
  );
  if (
    !record ||
    record.format !== "agent-workbench-codex-test-run" ||
    record.version !== 1 ||
    record.runId !== runId
  )
    return false;
  try {
    const areaStat = await lstat(area, { bigint: true });
    const userDataStat = await lstat(userData, { bigint: true });
    if (
      !sameIdentity(record.area, areaStat) ||
      !sameIdentity(record.userData, userDataStat)
    )
      return false;
  } catch {
    return false;
  }
  // Claim this launch exactly once (exclusive create, never through a link).
  try {
    const marker = await open(
      join(area, `codex-test-launch-${launchId}.json`),
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await marker.writeFile(JSON.stringify({ runId, launchId }));
    } finally {
      await marker.close();
    }
    return true;
  } catch {
    return false;
  }
}

/** An absolute path that is already its own canonical (realpath) spelling. */
async function canonical(value: unknown): Promise<string | undefined> {
  if (typeof value !== "string" || !isPlainAbsolute(value)) return undefined;
  try {
    return (await realpath(value)) === value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Validated synthetic fixture: every path canonical and inside the area. */
export interface SyntheticCodexFixture {
  home: string;
  appRoot: string;
  executable: string;
  executableSize: bigint;
}

/**
 * Read the runner's fixture file: exactly 0600, exactly {home, appRoot,
 * executable}. All three must be canonical, distinct and strictly inside the
 * area; home is a directory outside the userData; the simulated executable
 * is a plain file whose size the synthetic component records and which is
 * never executed. No script or command can be named here (review I4).
 */
async function readSyntheticCodexFixture(
  mode: Extract<CodexCatalogMode, { kind: "synthetic" }>,
): Promise<SyntheticCodexFixture | undefined> {
  const bytes = await readPrivateBytes(mode.fixturePath, maxRecordBytes, true);
  if (!bytes) return undefined;
  let parsed: unknown;
  try {
    parsed = parseStrictJson(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
  } catch {
    return undefined;
  }
  const record = exactRecord(parsed, ["home", "appRoot", "executable"]);
  if (!record) return undefined;
  const home = await canonical(record.home);
  const appRoot = await canonical(record.appRoot);
  const executable = await canonical(record.executable);
  if (!home || !appRoot || !executable) return undefined;
  const paths = [home, appRoot, executable];
  if (
    !paths.every((path) => strictlyInside(path, mode.area)) ||
    new Set(paths).size !== paths.length ||
    home === mode.userData ||
    strictlyInside(home, mode.userData) ||
    !strictlyInside(executable, appRoot)
  )
    return undefined;
  try {
    const homeStat = await lstat(home);
    const metadata = await lstat(executable, { bigint: true });
    if (!homeStat.isDirectory() || !metadata.isFile()) return undefined;
    return { home, appRoot, executable, executableSize: metadata.size };
  } catch {
    return undefined;
  }
}

/**
 * Load the frozen helper's source: a regular non-link file of the current
 * uid, at most 64 KiB, valid UTF-8, whose exact bytes hash to
 * SYNTHETIC_HELPER_SHA256. The returned string is what will run.
 */
export async function loadFrozenSyntheticHelper(
  path: string,
): Promise<string | undefined> {
  if (!isPlainAbsolute(path)) return undefined;
  const bytes = await readPrivateBytes(path, maxHelperBytes, false);
  if (!bytes) return undefined;
  if (
    createHash("sha256").update(bytes).digest("hex") !== SYNTHETIC_HELPER_SHA256
  )
    return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export type CodexConstructPlan =
  | { kind: "off" }
  | {
      kind: "synthetic";
      fixture: SyntheticCodexFixture;
      helperSource: string;
      journalPath: string;
      runId: string;
      launchId: string;
    }
  | { kind: "g3-candidate"; bound: BoundCodexG3Spec; launchId: string };

const offPlan: CodexConstructPlan = Object.freeze({ kind: "off" });

/**
 * Decide what main may build, in this order: the userData Electron actually
 * uses must be the gated one, then the shared per-run gate, then
 * (synthetic) the fixture and the frozen helper, or (G3) the private sample
 * bound to the runner's SHA-256. Nothing construct-specific is read before
 * the gate passes, and any failure plans "off" (no adapter, nothing starts).
 */
export async function planCodexConstruct(
  mode: CodexCatalogMode,
  deps: {
    helperPath: string;
    /** app.getPath("userData") as Electron actually uses it, when known. */
    actualUserData?: string;
    readSpec?: (
      path: string,
      sha256: string,
    ) => Promise<BoundCodexG3Spec | undefined>;
  },
): Promise<CodexConstructPlan> {
  if (
    mode.kind === "off" ||
    (deps.actualUserData !== undefined &&
      deps.actualUserData !== mode.userData) ||
    !(await verifyCodexTestRun(mode))
  )
    return offPlan;
  if (mode.kind === "synthetic") {
    const fixture = await readSyntheticCodexFixture(mode);
    const helperSource = fixture
      ? await loadFrozenSyntheticHelper(deps.helperPath)
      : undefined;
    return fixture && helperSource
      ? {
          kind: "synthetic",
          fixture,
          helperSource,
          journalPath: join(mode.area, CODEX_OWNED_JOURNAL),
          runId: mode.runId,
          launchId: mode.launchId,
        }
      : offPlan;
  }
  const bound = await (deps.readSpec ?? readCodexG3Spec)(
    mode.specPath,
    mode.specSha256,
  );
  return bound
    ? { kind: "g3-candidate", bound, launchId: mode.launchId }
    : offPlan;
}

/** One line of the owned-children journal (see codex-owned-journal.ts). */
type JournalEntry =
  | { event: "construct"; testRun: string }
  | {
      event: "spawn";
      seq: number;
      launch: "preflight" | "server";
      pid: number | null;
    }
  | {
      event: "exit";
      seq: number;
      code: number | null;
      signal: string | null;
    }
  | { event: "spawn-error"; seq: number };

/**
 * The synthetic construct: client options plus a live journal health view.
 * The component keeps the pinned version and team but points at the
 * simulated file; hash, signature and process samples are fixed fakes. The
 * launcher refuses any file other than that simulated executable and always
 * runs the verified helper source with process.execPath (Electron in node
 * mode) via -e, with the client's whitelisted environment plus only the
 * run-as-node switch. No shell, no PATH lookup, never the official binary.
 * Journal lines carry this launch's id, a gapless counter n, and exactly one
 * terminal event per child. `append` is injectable for tests; a failed write
 * is counted, and the launcher attempts to write a ".failed" sentinel.
 */
export function createSyntheticCodexConstruct(
  plan: Extract<CodexConstructPlan, { kind: "synthetic" }>,
  base: {
    clientVersion: string;
    workRoot: string;
    append?: (path: string, text: string) => void;
  },
): {
  options: CodexClientOptions;
  journal: () => { written: number; failed: number };
} {
  const { fixture, helperSource, journalPath, runId, launchId } = plan;
  const digest = "0".repeat(64);
  const component: CodexComponent = Object.freeze({
    appRoot: fixture.appRoot,
    bundle: fixture.appRoot,
    executable: fixture.executable,
    version: CODEX_COMPONENT.version,
    sha256: digest,
    size: fixture.executableSize,
    teamId: CODEX_COMPONENT.teamId,
  });
  const real = createCodexSystem();
  const system: CodexSystem = {
    uid: () => real.uid(),
    lstat: (path) => real.lstat(path),
    realpath: (path) => real.realpath(path),
    sha256: async () => digest,
    codesign: async () => ({ strict: true, teamId: CODEX_COMPONENT.teamId }),
    // An absolute unrelated comm makes the old-image guard decidable.
    processes: async () => [
      { pid: 1, startedAtSeconds: 0, comm: "/sbin/launchd" },
    ],
  };
  const append =
    base.append ??
    ((path: string, text: string) =>
      appendFileSync(path, text, { mode: 0o600 }));
  let n = 0;
  let written = 0;
  let failed = 0;
  let seq = 0;
  const journal = (entry: JournalEntry) => {
    n++;
    try {
      append(
        journalPath,
        `${JSON.stringify({ n, run: launchId, ...entry })}\n`,
      );
      written++;
    } catch {
      failed++;
      try {
        writeFileSync(`${journalPath}.failed`, "", { flag: "a", mode: 0o600 });
      } catch {
        // The live counter still exposes the failure.
      }
    }
  };
  journal({ event: "construct", testRun: runId });
  const options: CodexClientOptions = {
    enabled: true,
    clientVersion: base.clientVersion,
    workRoot: base.workRoot,
    home: () => fixture.home,
    system,
    component,
    spawn: (file, args, spawnOptions) => {
      if (file !== fixture.executable)
        throw new Error("Only the synthetic fixture can be started.");
      const child = nodeSpawn(
        process.execPath,
        ["--input-type=module", "-e", helperSource, "--", ...args],
        {
          cwd: spawnOptions.cwd,
          env: { ...spawnOptions.env, ELECTRON_RUN_AS_NODE: "1" },
          stdio: "pipe",
          shell: false,
          detached: false,
        },
      );
      const id = ++seq;
      const hadPid = child.pid !== undefined;
      journal({
        event: "spawn",
        seq: id,
        launch: args.includes("--print-startup-config")
          ? "preflight"
          : "server",
        pid: child.pid ?? null,
      });
      // Exactly one terminal line per child, whichever event comes first.
      // Attached before the client's listeners, so the line is written
      // before the client can release admission on this exit.
      let settled = false;
      child.once("exit", (code, signal) => {
        if (settled) return;
        settled = true;
        journal({ event: "exit", seq: id, code, signal });
      });
      child.once("error", () => {
        if (settled || hadPid || child.pid !== undefined) return;
        settled = true;
        journal({ event: "spawn-error", seq: id });
      });
      return child;
    },
  };
  return { options, journal: () => ({ written, failed }) };
}

/**
 * G3 narrowing: the candidate construct may only prepare, verify and read the
 * one project named in the private sample file. Any other project is
 * scope-unverified before the real reader is consulted.
 */
export function restrictCodexAdapterToProject(
  adapter: CodexCatalogSourceAdapter,
  projectPath: string,
): CodexCatalogSourceAdapter {
  const approved = (project: ProjectScope) =>
    project.directoryIdentity.canonicalPath === projectPath;
  const refused: Result<CodexScopedPage> = {
    ok: false,
    error: {
      code: "SERVICE_UNAVAILABLE",
      message: "无法读取 Codex 会话目录。",
      reason: "scope-unverified",
    },
  };
  return {
    prepareSource: async (project, signal) =>
      approved(project)
        ? adapter.prepareSource(project, signal)
        : ({
            ok: true,
            value: { available: false, reason: "scope-unverified" },
          } satisfies Result<SourcePreparation>),
    verifyScope: async (scope): Promise<CatalogFailureReason | null> =>
      approved(scope) ? adapter.verifyScope(scope) : "scope-unverified",
    listCursorPage: async (scope, position, limit, signal) =>
      approved(scope)
        ? adapter.listCursorPage(scope, position, limit, signal)
        : refused,
  };
}

/** Electron MessageBoxOptions subset used by the Codex consent sheet. */
export interface CodexConsentOptions {
  type: "question";
  title: string;
  message: string;
  detail: string;
  buttons: [string, string];
  defaultId: 0;
  cancelId: 0;
}

/**
 * The Codex-only native consent. Index 0 (cancel) is both the default and the
 * cancel answer, so Return, Escape and closing the sheet never approve. The
 * directory, profile and component come from the trusted frozen scope.
 * The text states the approved side effects and limits plainly and avoids
 * claims of isolation, zero reads or account exclusivity.
 */
export function codexConsentOptions(
  scope: CodexBoundScope,
): CodexConsentOptions {
  return {
    type: "question",
    title: "允许读取 Codex 会话目录",
    message: "允许工作台通过 Codex 桌面版内置组件读取此项目的会话索引？",
    detail: [
      `项目目录：${scope.directoryIdentity.canonicalPath}`,
      `默认 Codex 资料目录：${scope.sourceInstance.configRoot}`,
      `官方组件：Codex 桌面版内置组件，固定版本 ${scope.codexReader.version}`,
      "只查询官方索引中工作目录与上述项目目录完全相同的会话，包括活跃与归档会话、子 Agent 和分叉。不读取会话正文，不接管、继续或新建会话，也不发送消息。",
      "官方列表响应可能附带会话名称或预览片段。工作台收到后即丢弃这些字段，只保留短 ID、更新时间、归档状态和关系，不另存、不展示也不转发；原始响应仍会短暂进入本机内存。",
      "账号范围按官方“当前账号可见”规则，可能包含旧版共享记录；使用 API Key 登录时不按账号筛选。这不是账号隔离。只接受当前账号独占记录时，请取消。",
      "官方组件会像正常打开 Codex 一样载入登录和配置，可能联网，可能读写已有运行库和诊断日志（含已配置的日志目录），也可能安装或更新自带系统技能和 installation_id。启动前它会检查数据位置、组织强制功能和遥测约束，工作台只取这几项有限结果，不读取配置、环境变量、凭据或私有数据库内容。",
      "只读取上述默认资料目录中已有的索引。这不是强物理或系统级写隔离，检查与启动之间仍可能发生变化。不接受这些正常副作用时，请取消。",
      "在其他 App 输入密码或密钥前，请先在会话页撤回读取权限。",
    ].join("\n\n"),
    buttons: ["取消", "允许读取 Codex 会话"],
    defaultId: 0,
    cancelId: 0,
  };
}

interface ClosableProcess {
  close(): Promise<{ exitObserved: boolean }>;
}

/**
 * Quit barrier over every owned process: the coordinator utility, the Claude
 * catalog utility and the Codex client. All three are asked to close in the
 * same call (also on each retry, which re-waits the same handles), and Quit
 * is confirmed only if every one observed its exit. A rejection counts as
 * unconfirmed. The existing Claude-side composer is reused, not modified.
 */
export function closeOwnedCatalogProcesses(
  coordinator: ClosableProcess,
  claude: ClosableProcess,
  codex: ClosableProcess,
): Promise<{ exitObserved: boolean }> {
  return closeCatalogUtilities(coordinator, {
    close: () => closeCatalogUtilities(claude, codex),
  });
}
