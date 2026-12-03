/**
 * Identity gate for the single supported Codex component: the CLI bundled in
 * the Codex desktop app, pinned to version 0.171.0-alpha.13 (design V3 §4,
 * decisions V1).
 *
 * Responsibility: decide, from metadata, a streamed SHA-256 and the system
 * code-signing verifier, whether the fixed executable is exactly the
 * whitelisted build, and run the conservative old-running-image guard. The
 * gate never executes the component itself.
 *
 * Boundaries and failure semantics:
 * - The path is fixed; nothing from the environment, IPC or the renderer can
 *   change it. Tests inject a component descriptor and system interface only
 *   through the trusted constructor.
 * - Every directory from the app root down to the executable, and the
 *   executable itself, must be a real directory/file (never a symlink), owned
 *   by root or the current user, and not writable by group or other.
 * - A successful hash + strict signature proof is cached only for identical
 *   (dev, ino, size, mtimeNs, ctimeNs) of the executable and (dev, ino,
 *   mtimeNs, ctimeNs) of every chain directory. Any difference recomputes.
 *   Failures are never cached. If metadata changes while hashing, the result
 *   is discarded (fail closed). Residual: a change deep inside the bundle that
 *   touches none of these entries is not detected by the cache; the strict
 *   signature check covers it whenever the proof is recomputed.
 * - The old-image guard compares the start time of running processes whose
 *   ps `comm` is the fixed path against the executable's ctime. A process that
 *   started at or before the ctime second may still run an older image and
 *   fails the gate ("stale"). This is a conservative rejection only;
 *   lstart/ctime are not a vnode identity proof. "clear" additionally needs
 *   every other sample to prove it is NOT the target: only an absolute comm
 *   that is neither a prefix of the target path (ps may truncate) nor an
 *   extension of it does. A bare name ("codex"), a relative or bracketed name,
 *   a possibly truncated path, an empty sample or a failed sample makes the
 *   guard "unknown", and callers must keep the real profile closed. Whether
 *   the platform's ps actually reports full paths is not assumed here; it
 *   needs separate metadata evidence. ps arguments (`args`) are never read.
 * - All identity failures map to the public reason endpoint-unavailable; the
 *   internal detail is kept for tests and diagnostics only.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { getuid } from "node:process";

/** Whitelisted component (OFFICIAL-BUNDLED-BINARY-IDENTITY / -SIGNATURE). */
export interface CodexComponent {
  /** First directory of the checked chain (the app bundle root). */
  readonly appRoot: string;
  /** Bundle passed to codesign so its sealed resources are covered. */
  readonly bundle: string;
  readonly executable: string;
  readonly version: string;
  readonly sha256: string;
  readonly size: bigint;
  readonly teamId: string;
}

export const CODEX_COMPONENT: CodexComponent = Object.freeze({
  appRoot: "/Applications/ChatGPT.app",
  bundle: "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app",
  executable:
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  version: "0.171.0-alpha.13",
  sha256: "3b6d00deea5fabc50ad34be1872b8e4ead1638d23c68fabb7837edc07f0cf1e0",
  size: 298_723_264n,
  teamId: "2DC432GLL2",
});

/** lstat result reduced to what the gates need. Times are nanoseconds. */
export interface PathStat {
  kind: "file" | "directory" | "symlink" | "other";
  mode: number;
  uid: number;
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

export interface ProcessSample {
  pid: number;
  /** Local start time in whole seconds (ps lstart precision). */
  startedAtSeconds: number;
  comm: string;
}

/**
 * Injectable system access. Every method fails soft: null means "could not
 * prove", which callers treat as failure (or "unknown" for processes).
 */
export interface CodexSystem {
  uid(): number;
  lstat(path: string): Promise<PathStat | null>;
  realpath(path: string): Promise<string | null>;
  sha256(path: string): Promise<string | null>;
  codesign(
    bundle: string,
  ): Promise<{ strict: boolean; teamId: string | null } | null>;
  processes(): Promise<ProcessSample[] | null>;
}

export interface CodexComponentIdentity {
  /** Metadata key the proof was made for; compared by unchanged(). */
  readonly key: string;
  readonly ctimeNs: bigint;
}

export type CodexComponentVerdict =
  | {
      ok: true;
      identity: CodexComponentIdentity;
      oldImageGuard: "clear" | "unknown";
    }
  | {
      ok: false;
      reason: "endpoint-unavailable";
      detail: "metadata" | "hash" | "signature" | "changed" | "old-image";
    };

const writableByOthers = 0o022;

/** Directories from appRoot down to the executable's parent, inclusive. */
function chainOf(component: CodexComponent): string[] | null {
  const parent = dirname(component.executable);
  if (
    parent !== component.appRoot &&
    !parent.startsWith(`${component.appRoot}/`)
  )
    return null;
  const chain: string[] = [];
  for (let current = parent; ; current = dirname(current)) {
    chain.unshift(current);
    if (current === component.appRoot) return chain;
    if (current === dirname(current)) return null;
  }
}

function safeOwner(stat: PathStat, uid: number): boolean {
  return (
    (stat.uid === 0 || stat.uid === uid) && (stat.mode & writableByOthers) === 0
  );
}

export class CodexComponentGate {
  #proven?: string;

  constructor(
    private readonly system: CodexSystem,
    private readonly component: CodexComponent = CODEX_COMPONENT,
  ) {}

  /**
   * Snapshot the metadata of the whole chain and the executable. Returns the
   * cache key and the executable ctime, or null when any entry is unsafe.
   */
  async #metadata(): Promise<{ key: string; ctimeNs: bigint } | null> {
    const chain = chainOf(this.component);
    if (!chain) return null;
    const uid = this.system.uid();
    const parts: string[] = [];
    for (const directory of chain) {
      const stat = await this.system.lstat(directory);
      if (!stat || stat.kind !== "directory" || !safeOwner(stat, uid))
        return null;
      parts.push(`d:${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}`);
    }
    const file = await this.system.lstat(this.component.executable);
    if (
      !file ||
      file.kind !== "file" ||
      !safeOwner(file, uid) ||
      file.size !== this.component.size
    )
      return null;
    parts.push(
      `f:${file.dev}:${file.ino}:${file.size}:${file.mtimeNs}:${file.ctimeNs}`,
    );
    return { key: parts.join("|"), ctimeNs: file.ctimeNs };
  }

  /** Full verification (hash and signature only when the cache misses). */
  async verify(): Promise<CodexComponentVerdict> {
    const fail = (
      detail: Extract<CodexComponentVerdict, { ok: false }>["detail"],
    ) => ({ ok: false, reason: "endpoint-unavailable", detail }) as const;
    try {
      const before = await this.#metadata();
      if (!before) return fail("metadata");
      if (this.#proven !== before.key) {
        this.#proven = undefined;
        const digest = await this.system.sha256(this.component.executable);
        if (digest !== this.component.sha256) return fail("hash");
        const signature = await this.system.codesign(this.component.bundle);
        if (!signature?.strict || signature.teamId !== this.component.teamId)
          return fail("signature");
        const after = await this.#metadata();
        if (!after || after.key !== before.key) return fail("changed");
        this.#proven = before.key;
      }
      const guard = await this.#oldImageGuard(before.ctimeNs);
      if (guard === "stale") return fail("old-image");
      return {
        ok: true,
        identity: Object.freeze({ key: before.key, ctimeNs: before.ctimeNs }),
        oldImageGuard: guard,
      };
    } catch {
      return fail("metadata");
    }
  }

  /** Metadata-only recheck against an earlier proof (no hash, no codesign). */
  async unchanged(identity: CodexComponentIdentity): Promise<boolean> {
    try {
      const now = await this.#metadata();
      return (
        now !== null &&
        now.key === identity.key &&
        this.#proven === identity.key
      );
    } catch {
      return false;
    }
  }

  /**
   * "stale" if any exact-path sample may run an older image; otherwise
   * "unknown" unless every remaining sample provably names another file. A
   * definite stale match takes precedence over unprovable samples.
   */
  async #oldImageGuard(
    ctimeNs: bigint,
  ): Promise<"clear" | "unknown" | "stale"> {
    const samples = await this.system.processes();
    if (!samples || samples.length === 0) return "unknown";
    const target = this.component.executable;
    const ctimeSeconds = Number(ctimeNs / 1_000_000_000n);
    let unprovable = false;
    for (const { comm, startedAtSeconds } of samples) {
      if (comm === target) {
        if (startedAtSeconds <= ctimeSeconds) return "stale";
        continue;
      }
      const otherFile =
        comm.startsWith("/") &&
        !target.startsWith(comm) &&
        !comm.startsWith(target);
      if (!otherFile) unprovable = true;
    }
    return unprovable ? "unknown" : "clear";
  }
}

const months = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const psLine =
  /^\s*(\d+)\s+[A-Z][a-z]{2}\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(.+)$/;

/**
 * Parse `ps -axo pid=,lstart=,comm=` (LANG=C). Any unparsable line makes the
 * whole sample unknown (null) rather than silently skipping a process.
 */
export function parsePsOutput(text: string): ProcessSample[] | null {
  const samples: ProcessSample[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const match = psLine.exec(line);
    const month = match ? months.indexOf(match[2]!) : -1;
    if (!match || month < 0) return null;
    const started = new Date(
      Number(match[7]),
      month,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6]),
    ).getTime();
    if (!Number.isFinite(started)) return null;
    samples.push({
      pid: Number(match[1]),
      startedAtSeconds: started / 1000,
      comm: match[8]!,
    });
  }
  return samples;
}

/** Extract exactly one well-formed TeamIdentifier from `codesign -dv` output.
 * Every other line is ignored and not retained. */
export function parseCodesignTeam(text: string): string | null {
  const teams = text
    .split("\n")
    .filter((line) => line.startsWith("TeamIdentifier="))
    .map((line) => line.slice("TeamIdentifier=".length).trim());
  return teams.length === 1 && /^[A-Z0-9]{10}$/.test(teams[0]!)
    ? teams[0]!
    : null;
}

function run(
  file: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string } | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        shell: false,
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error && typeof (error as { code?: unknown }).code !== "number")
          return resolve(null);
        resolve({
          code: error ? ((error as { code?: number }).code ?? null) : 0,
          stdout,
          stderr,
        });
      },
    );
  });
}

/**
 * Production system access: native lstat/realpath, a streamed SHA-256,
 * /usr/bin/codesign (strict verify, then -dv for the team only) and
 * /bin/ps without the args column. No shell; minimal fixed environment.
 */
export function createCodexSystem(): CodexSystem {
  return {
    uid: () => getuid?.() ?? -1,
    async lstat(path) {
      try {
        const stat = await lstat(path, { bigint: true });
        return {
          kind: stat.isSymbolicLink()
            ? "symlink"
            : stat.isFile()
              ? "file"
              : stat.isDirectory()
                ? "directory"
                : "other",
          mode: Number(stat.mode),
          uid: Number(stat.uid),
          dev: stat.dev,
          ino: stat.ino,
          size: stat.size,
          mtimeNs: stat.mtimeNs,
          ctimeNs: stat.ctimeNs,
        };
      } catch {
        return null;
      }
    },
    async realpath(path) {
      try {
        return await realpath(path);
      } catch {
        return null;
      }
    },
    sha256(path) {
      return new Promise((resolve) => {
        const hash = createHash("sha256");
        createReadStream(path)
          .on("data", (chunk) => hash.update(chunk))
          .on("error", () => resolve(null))
          .on("end", () => resolve(hash.digest("hex")));
      });
    },
    async codesign(bundle) {
      const verify = await run("/usr/bin/codesign", [
        "--verify",
        "--strict",
        bundle,
      ]);
      if (!verify) return null;
      if (verify.code !== 0) return { strict: false, teamId: null };
      const details = await run("/usr/bin/codesign", ["-dv", bundle]);
      if (!details || details.code !== 0) return null;
      return { strict: true, teamId: parseCodesignTeam(details.stderr) };
    },
    async processes() {
      const ps = await run("/bin/ps", ["-axo", "pid=,lstart=,comm="]);
      return ps && ps.code === 0 ? parsePsOutput(ps.stdout) : null;
    },
  };
}
