/**
 * Main-process Codex catalog wiring decisions (P3). Pure or metadata-only
 * helpers, kept out of main.ts so they can be tested without Electron.
 *
 * Responsibility and boundaries:
 * - Decide which of three constructs this launch may build:
 *   - "off" (production and every launch that is not explicitly eligible):
 *     the Codex client exists only for the Quit barrier, stays disabled and is
 *     not wired into the bridge, so Codex shows a fixed "disabled" state and
 *     no process, profile lookup or consent can happen.
 *   - "synthetic" (G2 tests only): a frozen owned fake helper inside the
 *     test's private area, run with process.execPath. Its identity checks are
 *     faked on purpose, which is why the construct is reachable only inside
 *     the strict gate below and never from a renderer or IPC.
 *   - "g3-candidate" (prepared, reviewed G3 entry; never run by this package):
 *     the real pinned component and default profile with the unchanged
 *     identity gate (an UNKNOWN old-image guard still refuses), restricted to
 *     the single project named by a strict private sample file, and every
 *     grant still needs the native "allow this time" answer.
 * - The strict gate is: not packaged, NODE_ENV=test, an absolute dedicated
 *   test userData, and exactly one construct flag with an absolute canonical
 *   path. Any doubt yields "off". Nothing here accepts a profile, command or
 *   binary path from the renderer, IPC or the sample file.
 * - The consent wording for the Codex-only native sheet lives here so the
 *   approved disclosures can be asserted word by word.
 * - closeOwnedCatalogProcesses composes the existing two-utility barrier with
 *   the Codex client so Quit completes only after every owned process
 *   actually exited; the Claude module is reused unchanged.
 */
import { spawn as nodeSpawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, normalize } from "node:path";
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
import {
  isCatalogTimestamp,
  isCatalogUuid,
  type CatalogFailureReason,
} from "../shared/catalog.js";
import type { Result } from "../shared/contracts.js";
import type { CodexCatalogSourceAdapter } from "./catalog-ports.js";
import { closeCatalogUtilities } from "./claude-catalog-client.js";
import type { CodexClientOptions } from "./codex-catalog-client.js";

/** Value: absolute path of the synthetic fixture JSON inside the test area. */
export const CODEX_SYNTHETIC_FLAG = "--workbench-test-codex-synthetic=";
/** Value: absolute path of the private G3 sample file (owner-only 0600). */
export const CODEX_G3_SPEC_FLAG = "--workbench-test-codex-g3-spec=";

/** Largest private JSON file read by either construct. */
const maxPrivateJsonBytes = 4096;

export type CodexCatalogMode =
  | { kind: "off" }
  | { kind: "synthetic"; fixturePath: string; area: string }
  | { kind: "g3-candidate"; specPath: string };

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

/**
 * Select the construct. `testUserData` is the value main parsed only for
 * unpackaged NODE_ENV=test launches; the other gate inputs are re-checked
 * here so a caller mistake still fails closed.
 */
export function selectCodexCatalogMode(input: {
  isPackaged: boolean;
  nodeEnv: string | undefined;
  testUserData: string | undefined;
  argv: readonly string[];
}): CodexCatalogMode {
  const { isPackaged, nodeEnv, testUserData, argv } = input;
  if (
    isPackaged ||
    nodeEnv !== "test" ||
    testUserData === undefined ||
    !isPlainAbsolute(testUserData)
  )
    return off;
  const values = (prefix: string) =>
    argv
      .filter((arg) => arg.startsWith(prefix))
      .map((arg) => arg.slice(prefix.length));
  const synthetic = values(CODEX_SYNTHETIC_FLAG);
  const g3 = values(CODEX_G3_SPEC_FLAG);
  if (synthetic.length + g3.length !== 1) return off;
  if (synthetic.length === 1) {
    // The fixture must live in the runner's private area: the parent of the
    // dedicated userData, which the runner created for this launch only.
    const area = dirname(testUserData);
    const fixturePath = synthetic[0]!;
    return isPlainAbsolute(fixturePath) &&
      area !== "/" &&
      strictlyInside(fixturePath, area)
      ? { kind: "synthetic", fixturePath, area }
      : off;
  }
  const specPath = g3[0]!;
  return isPlainAbsolute(specPath) ? { kind: "g3-candidate", specPath } : off;
}

/**
 * Read a small owner-only JSON file without following a symlink. Returns
 * undefined (never an error text, path or content) for any doubt: not a
 * regular file, another owner, group/other permission bits, oversize, a file
 * growing after stat, or invalid JSON.
 */
async function readPrivateJson(path: string): Promise<unknown> {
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
        metadata.size > maxPrivateJsonBytes
      )
        return undefined;
      const bytes = Buffer.alloc(maxPrivateJsonBytes + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > maxPrivateJsonBytes) return undefined;
      return JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}

/** Own enumerable data fields exactly equal to `keys`, plain object only. */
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

/** An absolute path that is already its own canonical (realpath) spelling. */
async function canonical(value: unknown): Promise<string | undefined> {
  if (typeof value !== "string" || !isPlainAbsolute(value)) return undefined;
  try {
    return (await realpath(value)) === value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** One independently obtained native sample the G3 runner compares. */
export interface CodexG3Sample {
  threadId: string;
  updatedAt: string;
  archived: "yes" | "no";
  kind: "session" | "fork" | "child" | "unknown";
}

export interface CodexG3Spec {
  /** The one approved project; other projects are refused in this construct. */
  projectPath: string;
  samples: CodexG3Sample[];
}

const g3Kinds = ["session", "fork", "child", "unknown"] as const;

/**
 * The private G3 sample contract (owner-only 0600, at most 4 KiB). It carries
 * only the approved project and independently obtained samples. It has no
 * approval, profile, binary, command or signature field: those are fixed by
 * the product, and approval happens only in the native sheet. Unknown keys
 * reject the whole file.
 */
export async function readCodexG3Spec(
  path: string,
): Promise<CodexG3Spec | undefined> {
  const record = exactRecord(await readPrivateJson(path), [
    "format",
    "version",
    "projectPath",
    "samples",
  ]);
  if (
    !record ||
    record.format !== "agent-workbench-codex-g3-sample" ||
    record.version !== 1 ||
    !Array.isArray(record.samples) ||
    record.samples.length < 1 ||
    record.samples.length > 8
  )
    return undefined;
  const projectPath = await canonical(record.projectPath);
  if (!projectPath) return undefined;
  const samples: CodexG3Sample[] = [];
  for (const entry of record.samples as unknown[]) {
    const sample = exactRecord(entry, [
      "threadId",
      "updatedAt",
      "archived",
      "kind",
    ]);
    if (
      !sample ||
      !isCatalogUuid(sample.threadId) ||
      !isCatalogTimestamp(sample.updatedAt) ||
      (sample.archived !== "yes" && sample.archived !== "no") ||
      !g3Kinds.some((kind) => kind === sample.kind)
    )
      return undefined;
    samples.push({
      threadId: sample.threadId as string,
      updatedAt: sample.updatedAt as string,
      archived: sample.archived,
      kind: sample.kind as CodexG3Sample["kind"],
    });
  }
  return { projectPath, samples };
}

/** Validated synthetic fixture: every path canonical and inside the area. */
export interface SyntheticCodexFixture {
  home: string;
  appRoot: string;
  executable: string;
  helperScript: string;
  executableSize: bigint;
}

/**
 * Read the runner's fixture file ({home, appRoot, executable, helperScript}).
 * All four must be canonical, distinct and strictly inside the private test
 * area, so neither the real home, the official component nor a repository
 * script can be named. The fake executable is a plain file whose size the
 * synthetic component records; it is never executed.
 */
export async function readSyntheticCodexFixture(
  mode: Extract<CodexCatalogMode, { kind: "synthetic" }>,
): Promise<SyntheticCodexFixture | undefined> {
  const record = exactRecord(await readPrivateJson(mode.fixturePath), [
    "home",
    "appRoot",
    "executable",
    "helperScript",
  ]);
  if (!record) return undefined;
  const area = await canonical(mode.area);
  const home = await canonical(record.home);
  const appRoot = await canonical(record.appRoot);
  const executable = await canonical(record.executable);
  const helperScript = await canonical(record.helperScript);
  if (!area || !home || !appRoot || !executable || !helperScript)
    return undefined;
  const paths = [home, appRoot, executable, helperScript];
  if (
    !paths.every((path) => strictlyInside(path, area)) ||
    new Set(paths).size !== paths.length ||
    !strictlyInside(executable, appRoot)
  )
    return undefined;
  try {
    const metadata = await lstat(executable, { bigint: true });
    const script = await lstat(helperScript);
    if (!metadata.isFile() || !script.isFile()) return undefined;
    return {
      home,
      appRoot,
      executable,
      helperScript,
      executableSize: metadata.size,
    };
  } catch {
    return undefined;
  }
}

/**
 * Client options for the synthetic construct. The component keeps the pinned
 * version and team but points at the fake file; hash, signature and process
 * samples are fixed fakes. The launcher refuses any file other than that fake
 * and always runs the owned helper script with process.execPath (Electron in
 * node mode), with the client's whitelisted environment plus only the
 * run-as-node switch. No shell, no PATH lookup, never the official binary.
 */
export function syntheticCodexClientOptions(
  fixture: SyntheticCodexFixture,
  base: { clientVersion: string; workRoot: string },
): CodexClientOptions {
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
  return {
    enabled: true,
    clientVersion: base.clientVersion,
    workRoot: base.workRoot,
    home: () => fixture.home,
    system,
    component,
    spawn: (file, args, options) => {
      if (file !== fixture.executable)
        throw new Error("Only the synthetic fixture can be started.");
      return nodeSpawn(process.execPath, [fixture.helperScript, ...args], {
        cwd: options.cwd,
        env: { ...options.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: "pipe",
        shell: false,
        detached: false,
      });
    },
  };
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
