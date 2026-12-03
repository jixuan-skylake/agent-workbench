/**
 * Metadata-only baseline of a Codex profile for the G3 acceptance (prepared,
 * not run by this package). It never opens, reads or hashes any file body:
 * only directory names and lstat metadata are taken.
 *
 * Captured, per decision V1.1 B2.5 and the P3 brief:
 * - top-level *.sqlite, *.sqlite-wal and *.sqlite-shm entries of the profile
 *   (names filtered before anything is kept; other names are discarded),
 * - config.toml and installation_id metadata (existence, identity, size,
 *   mtime), never their contents,
 * - skills/.system and its direct entries (system skill folders and marker
 *   files), names and metadata only.
 *
 * compareCodexProfileMetadata reports counts and booleans. G3 fails when a
 * new *.sqlite appears or the existing state database changes identity; the
 * other changes are reported separately, since the official component may
 * legitimately update them (the consent sheet discloses this).
 */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface EntryMetadata {
  name: string;
  kind: "file" | "directory" | "symlink" | "other";
  dev: string;
  ino: string;
  size: string;
  mtimeNs: string;
  mode: number;
}

export interface CodexProfileMetadata {
  sqlite: EntryMetadata[];
  config: EntryMetadata | null;
  installationId: EntryMetadata | null;
  systemSkills: EntryMetadata | null;
  systemSkillEntries: EntryMetadata[];
}

const sqliteName = /\.sqlite(?:-wal|-shm)?$/;
const stateDatabase = "state_5.sqlite";

async function metadata(
  directory: string,
  name: string,
): Promise<EntryMetadata | null> {
  try {
    const stat = await lstat(join(directory, name), { bigint: true });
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
  } catch {
    return null;
  }
}

async function names(directory: string): Promise<string[]> {
  try {
    return (await readdir(directory)).sort();
  } catch {
    return [];
  }
}

async function entries(
  directory: string,
  filter: (name: string) => boolean,
): Promise<EntryMetadata[]> {
  const result: EntryMetadata[] = [];
  for (const name of (await names(directory)).filter(filter)) {
    const entry = await metadata(directory, name);
    if (entry) result.push(entry);
  }
  return result;
}

/** Take the metadata-only baseline of one Codex profile directory. */
export async function captureCodexProfileMetadata(
  codexHome: string,
): Promise<CodexProfileMetadata> {
  const skills = join(codexHome, "skills");
  const system = join(skills, ".system");
  return {
    sqlite: await entries(codexHome, (name) => sqliteName.test(name)),
    config: await metadata(codexHome, "config.toml"),
    installationId: await metadata(codexHome, "installation_id"),
    systemSkills: await metadata(skills, ".system"),
    systemSkillEntries: await entries(system, () => true),
  };
}

export interface CodexProfileComparison {
  pass: boolean;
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

/** Compare two baselines. Only counts and booleans leave this function. */
export function compareCodexProfileMetadata(
  before: CodexProfileMetadata,
  after: CodexProfileMetadata,
): CodexProfileComparison {
  const sqlite = diff(before.sqlite, after.sqlite);
  const newSqliteFiles = after.sqlite.filter(
    (entry) => entry.name.endsWith(".sqlite") && !sqlite.old.has(entry.name),
  ).length;
  const stateBefore = sqlite.old.get(stateDatabase);
  const stateAfter = sqlite.now.get(stateDatabase);
  const stateDatabasePresent =
    stateBefore?.kind === "file" && stateAfter?.kind === "file";
  const stateIdentityChanged = identity(stateBefore) !== identity(stateAfter);
  const skills = diff(before.systemSkillEntries, after.systemSkillEntries);
  return {
    pass: newSqliteFiles === 0 && stateDatabasePresent && !stateIdentityChanged,
    newSqliteFiles,
    removedSqliteEntries: sqlite.removed,
    changedSqliteEntries: sqlite.changed,
    stateDatabasePresent,
    stateIdentityChanged,
    configChanged: version(before.config) !== version(after.config),
    installationIdChanged:
      version(before.installationId) !== version(after.installationId),
    systemSkillEntriesAdded: skills.added,
    systemSkillEntriesRemoved: skills.removed,
    systemSkillEntriesChanged:
      skills.changed +
      (version(before.systemSkills) !== version(after.systemSkills) ? 1 : 0),
  };
}
