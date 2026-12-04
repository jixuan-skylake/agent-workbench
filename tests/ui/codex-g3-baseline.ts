/**
 * Metadata-only baseline of a Codex profile for the G3 acceptance (prepared,
 * not run by this package). It never opens, reads or hashes any file body:
 * only directory names and lstat metadata are taken.
 *
 * Captured, per decision V1.1 B2.5 and the P3 brief:
 * - top-level *.sqlite, *.sqlite-wal and *.sqlite-shm entries of the profile
 *   (names filtered before anything is kept; other names are discarded),
 * - config.toml and installation_id metadata, never their contents,
 * - skills/.system and its direct entries (system skill folders and marker
 *   files), names and metadata only.
 *
 * P3 R1/R2 (review I3) rules:
 * - The directory listing decides what exists. An optional entry
 *   (config.toml, installation_id, skills, skills/.system) that is not listed
 *   is absent. Once listed, any later failure to read its metadata, including
 *   ENOENT because it vanished, is a recorded problem (incomplete), never
 *   "absent". Problems are codes only, never names, paths or error text.
 * - The existing state database state_5.sqlite is required: not listed, not
 *   readable or not a regular file makes the capture incomplete, so the G3
 *   runner never launches without it.
 * - Directories are never followed: the profile root is lstat-checked to be a
 *   real directory before anything may resolve it, and a link is refused
 *   without resolving its target; only then is the root's own spelling
 *   compared with realpath (canonical) and its owner checked. skills and
 *   .system are lstat-checked as real directories before listing, and every
 *   listed directory must keep its identity (device, inode, mtime) across the
 *   listing. A swap between the check and the listing is narrowed by the
 *   second check, not made impossible.
 * - An entry that was listed but whose metadata cannot be read is kept with
 *   kind "unavailable", so a new *.sqlite name still counts as new.
 *
 * compareCodexProfileMetadata gives FAIL for a definitive failure (a new
 * *.sqlite name; a state database identity that changed when both sides
 * observed it; or a state database that the before side observed and the
 * complete after listing no longer contains), UNKNOWN when either side is
 * incomplete without such a failure, and PASS otherwise. Other changes are reported separately, since
 * the official component may legitimately update them (disclosed in the
 * consent sheet).
 */
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

/** Filesystem calls used by the capture; tests inject failures here. */
export interface BaselineFs {
  lstat(path: string): Promise<{
    dev: bigint;
    ino: bigint;
    size: bigint;
    mode: bigint;
    uid: bigint;
    mtimeNs: bigint;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }>;
  readdir(path: string): Promise<string[]>;
  realpath(path: string): Promise<string>;
}

const defaultFs: BaselineFs = {
  lstat: (path) => lstat(path, { bigint: true }),
  readdir: (path) => readdir(path),
  realpath: (path) => realpath(path),
};

export interface EntryMetadata {
  name: string;
  kind: "file" | "directory" | "symlink" | "other" | "unavailable";
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  mode: number;
}

export interface CodexProfileMetadata {
  /** True once the profile root itself was listed without a problem. */
  rootListed: boolean;
  sqlite: EntryMetadata[];
  config: EntryMetadata | null;
  installationId: EntryMetadata | null;
  systemSkills: EntryMetadata | null;
  systemSkillEntries: EntryMetadata[];
}

export interface CodexProfileCapture {
  /** False when any required observation failed (see problems). */
  complete: boolean;
  /** Problem codes only; never names, paths or error text. */
  problems: string[];
  metadata: CodexProfileMetadata;
}

const sqliteName = /\.sqlite(?:-wal|-shm)?$/;
const stateDatabase = "state_5.sqlite";
type Stat = Awaited<ReturnType<BaselineFs["lstat"]>>;
type Lookup =
  | { status: "present"; stat: Stat }
  | { status: "absent" }
  | { status: "error" };

async function look(fs: BaselineFs, path: string): Promise<Lookup> {
  try {
    return { status: "present", stat: await fs.lstat(path) };
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT"
      ? { status: "absent" }
      : { status: "error" };
  }
}

function describe(name: string, stat: Stat): EntryMetadata {
  return {
    name,
    kind: stat.isSymbolicLink()
      ? "symlink"
      : stat.isFile()
        ? "file"
        : stat.isDirectory()
          ? "directory"
          : "other",
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    mode: Number(stat.mode & 0o7777n),
  };
}

const unavailable = (name: string): EntryMetadata => ({
  name,
  kind: "unavailable",
  dev: "",
  ino: "",
  size: "",
  mtimeNs: "",
  mode: 0,
});

const sameDirectory = (a: Stat, b: Stat) =>
  a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs;

/**
 * List a directory that was already verified as a real directory, then make
 * sure it is still the same directory. Returns the names or a problem.
 */
async function enumerate(
  fs: BaselineFs,
  path: string,
  before: Stat,
): Promise<{ names: string[] } | { problem: "unreadable" | "changed" }> {
  let names: string[];
  try {
    names = (await fs.readdir(path)).sort();
  } catch {
    return { problem: "unreadable" };
  }
  const after = await look(fs, path);
  if (
    after.status !== "present" ||
    !after.stat.isDirectory() ||
    after.stat.isSymbolicLink() ||
    !sameDirectory(before, after.stat)
  )
    return { problem: "changed" };
  return { names };
}

/** Metadata of each listed name; a listed entry is never dropped. */
async function entries(
  fs: BaselineFs,
  directory: string,
  names: string[],
): Promise<{ list: EntryMetadata[]; missing: number }> {
  const list: EntryMetadata[] = [];
  let missing = 0;
  for (const name of names) {
    const found = await look(fs, join(directory, name));
    if (found.status === "present") list.push(describe(name, found.stat));
    else {
      list.push(unavailable(name));
      missing++;
    }
  }
  return { list, missing };
}

/** Take the metadata-only baseline of one Codex profile directory. */
export async function captureCodexProfileMetadata(
  codexHome: string,
  fs: BaselineFs = defaultFs,
): Promise<CodexProfileCapture> {
  const problems: string[] = [];
  const metadata: CodexProfileMetadata = {
    rootListed: false,
    sqlite: [],
    config: null,
    installationId: null,
    systemSkills: null,
    systemSkillEntries: [],
  };
  const done = () => ({ complete: problems.length === 0, problems, metadata });

  const root = await look(fs, codexHome);
  if (root.status === "absent") {
    problems.push("root-missing");
    return done();
  }
  if (root.status === "error") {
    problems.push("root-unreadable");
    return done();
  }
  // Refuse a link or non-directory before anything could resolve it.
  if (!root.stat.isDirectory() || root.stat.isSymbolicLink()) {
    problems.push("root-not-directory");
    return done();
  }
  let canonical: string | undefined;
  try {
    canonical = await fs.realpath(codexHome);
  } catch {
    canonical = undefined;
  }
  if (canonical !== codexHome) {
    problems.push("root-not-canonical");
    return done();
  }
  if (root.stat.uid !== BigInt(process.getuid?.() ?? -1)) {
    problems.push("root-owner");
    return done();
  }
  const listing = await enumerate(fs, codexHome, root.stat);
  if ("problem" in listing) {
    problems.push(`root-${listing.problem}`);
    return done();
  }
  metadata.rootListed = true;
  const listed = new Set(listing.names);
  const sqlite = await entries(
    fs,
    codexHome,
    listing.names.filter((name) => sqliteName.test(name)),
  );
  metadata.sqlite = sqlite.list;
  if (sqlite.missing > 0) problems.push("sqlite-entry-unavailable");
  const state = sqlite.list.find((entry) => entry.name === stateDatabase);
  if (!state) problems.push("state-database-missing");
  else if (state.kind !== "file" && state.kind !== "unavailable")
    problems.push("state-database-not-file");

  // Optional entries: absent only when the listing does not contain them.
  for (const [name, field] of [
    ["config.toml", "config"],
    ["installation_id", "installationId"],
  ] as const) {
    if (!listed.has(name)) continue;
    const found = await look(fs, join(codexHome, name));
    if (found.status === "present")
      metadata[field] = describe(name, found.stat);
    else problems.push(`${field}-unavailable`);
  }

  if (!listed.has("skills")) return done();
  const skillsPath = join(codexHome, "skills");
  const skills = await look(fs, skillsPath);
  if (skills.status !== "present") {
    problems.push("skills-unavailable");
    return done();
  }
  if (!skills.stat.isDirectory() || skills.stat.isSymbolicLink()) {
    problems.push("skills-not-directory");
    return done();
  }
  // skills must be listable and unchanged; .system is looked up only when
  // it is actually listed there (absent is permitted).
  const skillsListing = await enumerate(fs, skillsPath, skills.stat);
  if ("problem" in skillsListing) {
    problems.push(`skills-${skillsListing.problem}`);
    return done();
  }
  if (!skillsListing.names.includes(".system")) return done();
  const systemPath = join(skillsPath, ".system");
  const system = await look(fs, systemPath);
  if (system.status !== "present") {
    // Listed a moment ago: vanishing or an error is not "absent".
    problems.push("system-unavailable");
    return done();
  }
  metadata.systemSkills = describe(".system", system.stat);
  if (!system.stat.isDirectory() || system.stat.isSymbolicLink()) {
    problems.push("system-not-directory");
    return done();
  }
  const systemListing = await enumerate(fs, systemPath, system.stat);
  if ("problem" in systemListing) {
    problems.push(`system-${systemListing.problem}`);
    return done();
  }
  const systemEntries = await entries(fs, systemPath, systemListing.names);
  metadata.systemSkillEntries = systemEntries.list;
  if (systemEntries.missing > 0) problems.push("system-entry-unavailable");
  return done();
}

export interface CodexProfileComparison {
  verdict: "PASS" | "FAIL" | "UNKNOWN";
  newSqliteFiles: number;
  removedSqliteEntries: number;
  changedSqliteEntries: number;
  stateDatabasePresent: boolean;
  stateIdentityChanged: boolean;
  configChanged: boolean;
  installationIdChanged: boolean;
  systemSkillEntriesAdded: number;
  systemSkillEntriesRemoved: number;
  systemSkillEntriesChanged: number;
  beforeComplete: boolean;
  afterComplete: boolean;
}

const identity = (entry: EntryMetadata | null | undefined) =>
  entry ? `${entry.kind}:${entry.dev}:${entry.ino}` : "absent";
const version = (entry: EntryMetadata | null | undefined) =>
  entry
    ? `${identity(entry)}:${entry.size}:${entry.mtimeNs}:${entry.mode}`
    : "absent";

function diff(before: EntryMetadata[], after: EntryMetadata[]) {
  const old = new Map(before.map((entry) => [entry.name, entry]));
  const now = new Map(after.map((entry) => [entry.name, entry]));
  let added = 0;
  let removed = 0;
  let changed = 0;
  for (const [name, entry] of now) {
    const previous = old.get(name);
    if (!previous) added++;
    else if (version(previous) !== version(entry)) changed++;
  }
  for (const name of old.keys()) if (!now.has(name)) removed++;
  return { added, removed, changed, now, old };
}

/** Compare two captures. Only counts, booleans and a verdict leave here. */
export function compareCodexProfileMetadata(
  before: CodexProfileCapture,
  after: CodexProfileCapture,
): CodexProfileComparison {
  const sqlite = diff(before.metadata.sqlite, after.metadata.sqlite);
  const newSqliteFiles = after.metadata.sqlite.filter(
    (entry) => entry.name.endsWith(".sqlite") && !sqlite.old.has(entry.name),
  ).length;
  const stateBefore = sqlite.old.get(stateDatabase);
  const stateAfter = sqlite.now.get(stateDatabase);
  const observed = (entry: EntryMetadata | undefined) =>
    entry !== undefined && entry.kind !== "unavailable";
  const bothObserved = observed(stateBefore) && observed(stateAfter);
  const stateDatabasePresent =
    stateBefore?.kind === "file" && stateAfter?.kind === "file";
  const stateIdentityChanged =
    bothObserved && identity(stateBefore) !== identity(stateAfter);
  // Observed before as a regular file, absent from a successful after
  // listing: definitive, even though the after capture is incomplete.
  const stateGone =
    stateBefore?.kind === "file" &&
    after.metadata.rootListed === true &&
    stateAfter === undefined;
  const skills = diff(
    before.metadata.systemSkillEntries,
    after.metadata.systemSkillEntries,
  );
  const failed = newSqliteFiles > 0 || stateIdentityChanged || stateGone;
  return {
    verdict: failed
      ? "FAIL"
      : before.complete && after.complete
        ? "PASS"
        : "UNKNOWN",
    newSqliteFiles,
    removedSqliteEntries: sqlite.removed,
    changedSqliteEntries: sqlite.changed,
    stateDatabasePresent,
    stateIdentityChanged,
    configChanged:
      version(before.metadata.config) !== version(after.metadata.config),
    installationIdChanged:
      version(before.metadata.installationId) !==
      version(after.metadata.installationId),
    systemSkillEntriesAdded: skills.added,
    systemSkillEntriesRemoved: skills.removed,
    systemSkillEntriesChanged:
      skills.changed +
      (version(before.metadata.systemSkills) !==
      version(after.metadata.systemSkills)
        ? 1
        : 0),
    beforeComplete: before.complete,
    afterComplete: after.complete,
  };
}
