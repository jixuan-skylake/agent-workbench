/**
 * Owns the foundation SQLite file and its synchronous transactions. Callers use
 * one coordination process after taking the application single-instance lock.
 * External concurrent writers are outside this storage contract. Requests still
 * use immediate transactions so each write rechecks its receipt and invariants
 * before making changes.
 */
import Database from "better-sqlite3";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type {
  AddMemberOutcome,
  Connection,
  ErrorCode,
  Event,
  EventType,
  Member,
  Project,
  Result,
  StoredProjectSnapshot,
} from "../shared/contracts.js";
import {
  MAX_MEMBERS,
  type PublicCommand,
  validateAddMember,
  validateCreateProject,
  validateGetProject,
  validateListEvents,
  validatePublicCommand,
  validateRegisterConnection,
} from "../shared/validation.js";
import { WalValidationError, type WalMainHeader, verifyWal } from "./wal.js";

const SCHEMA_VERSION = 1;
const APPLICATION_ID = 0x41574231; // AWB1
const BUSY_TIMEOUT = 3000;
const PAGE_SIZE = 100;

const schemaSql = `
  CREATE TABLE connections (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('codex', 'deepseek-harness', 'claude-code', 'antigravity')),
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE TABLE projects (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    root_path TEXT NOT NULL UNIQUE,
    coordinator_member_id TEXT NOT NULL,
    coordinator_role TEXT NOT NULL DEFAULT 'coordinator' CHECK (coordinator_role = 'coordinator'),
    created_at TEXT NOT NULL,
    FOREIGN KEY (id, coordinator_member_id, coordinator_role)
      REFERENCES project_members(project_id, id, role) DEFERRABLE INITIALLY DEFERRED
  ) STRICT;

  CREATE TABLE project_members (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    connection_id TEXT NOT NULL REFERENCES connections(id),
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('coordinator', 'implementer', 'reviewer', 'tester')),
    joined_at TEXT NOT NULL,
    UNIQUE (project_id, connection_id),
    UNIQUE (project_id, id, role)
  ) STRICT;

  CREATE UNIQUE INDEX one_project_coordinator ON project_members(project_id)
    WHERE role = 'coordinator';

  CREATE TABLE events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    project_id TEXT REFERENCES projects(id),
    type TEXT NOT NULL CHECK (type IN ('connection.registered', 'project.created', 'member.added')),
    entity_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    actor TEXT NOT NULL DEFAULT 'local-user' CHECK (actor = 'local-user'),
    at TEXT NOT NULL,
    CHECK ((type = 'connection.registered') = (project_id IS NULL))
  ) STRICT;

  CREATE INDEX events_project_sequence ON events(project_id, seq);

  CREATE TABLE command_receipts (
    request_id TEXT PRIMARY KEY NOT NULL,
    op TEXT NOT NULL CHECK (op IN ('registerConnection', 'createProject', 'addMember')),
    digest TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    member_ids TEXT,
    disposition TEXT CHECK (disposition IN ('added', 'already_member')),
    CHECK ((op = 'createProject') = (member_ids IS NOT NULL)),
    CHECK ((op = 'addMember') = (disposition IS NOT NULL))
  ) STRICT;
`;

type StartupReason =
  | "schema-newer"
  | "corrupt"
  | "unknown-schema"
  | "open-failed"
  | "wal-unverified";

/** Main may translate this safe startup error without serializing the native cause. */
export class WorkbenchStoreStartupError extends Error {
  readonly code = "STORAGE_ERROR";
  constructor(readonly reason: StartupReason) {
    super(
      {
        "schema-newer": "本地记录由更新版本创建，请使用对应版本打开。",
        corrupt: "本地记录无法验证，已保留原文件。",
        "unknown-schema": "本地记录格式不受支持，已保留原文件。",
        "open-failed": "本地记录无法打开，请检查可用空间和访问权限。",
        "wal-unverified": "无法安全验证本地写前日志，已保留原文件供恢复。",
      }[reason],
    );
    this.name = "WorkbenchStoreStartupError";
  }
}

export interface ResolvedDirectory {
  path: string;
  device: string;
  inode: string;
}

interface Options {
  nativeBinding?: string;
}

interface Receipt {
  op: PublicCommand["op"];
  digest: string;
  entity_id: string;
  member_ids: string | null;
  disposition: AddMemberOutcome["disposition"] | null;
}

const connectionColumns = `id, name, provider, created_at AS createdAt,
  'unverified' AS status`;
const projectColumns = `id, name, root_path AS rootPath,
  coordinator_member_id AS coordinatorMemberId, created_at AS createdAt`;
const memberColumns = `id, project_id AS projectId, connection_id AS connectionId,
  name, role, joined_at AS joinedAt, 'project-name-and-role' AS sharing`;
const eventColumns = `seq, event_id AS eventId, project_id AS projectId,
  type, entity_id AS entityId, request_id AS requestId, at`;

function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

function fail(code: ErrorCode, message: string, field?: string): Result<never> {
  return {
    ok: false,
    error: { code, message, ...(field === undefined ? {} : { field }) },
  };
}

function errorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("code" in error))
    return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function inspectFile(path: string) {
  try {
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile()) throw new WorkbenchStoreStartupError("open-failed");
    return info;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
    return null;
  }
}

function fingerprint(path: string): string | null {
  const info = inspectFile(path);
  return info
    ? [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")
    : null;
}

/** Reject unknown headers before SQLite can create or recover source sidecars. */
function checkHeader(path: string): WalMainHeader {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const header = Buffer.alloc(100);
    if (
      !fstatSync(file).isFile() ||
      readSync(file, header, 0, header.length, 0) !== header.length ||
      header.toString("latin1", 0, 16) !== "SQLite format 3\0"
    ) {
      throw new WorkbenchStoreStartupError("corrupt");
    }
    const version = header.readUInt32BE(60);
    const app = header.readUInt32BE(68);
    checkMetadata(version, app);
    const pageSize = header.readUInt16BE(16);
    return {
      pageSize: pageSize === 1 ? 65536 : pageSize,
      walMode: header[18] === 2 && header[19] === 2,
    };
  } finally {
    closeSync(file);
  }
}

/** The WAL may hold the most recent page 1, so the header check is only an early rejection. */
function checkMetadata(version: number, app: number): void {
  if (app === APPLICATION_ID && version > SCHEMA_VERSION) {
    throw new WorkbenchStoreStartupError("schema-newer");
  }
  if (!(
    (version === 0 && app === 0) ||
    (version === SCHEMA_VERSION && app === APPLICATION_ID)
  )) {
    throw new WorkbenchStoreStartupError("unknown-schema");
  }
}

function schemaObjects(db: Database.Database): unknown[] {
  return db
    .prepare(
      "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name",
    )
    .all();
}

/** Derive the exact schema set, including SQLite's internal indexes, from the owned DDL. */
function ownedSchema(options: Database.Options): string {
  const memory = new Database(":memory:", options);
  try {
    memory.exec(schemaSql);
    return JSON.stringify(schemaObjects(memory));
  } finally {
    memory.close();
  }
}

function verifyDatabase(db: Database.Database, expected: string): "new" | "v1" {
  db.pragma("trusted_schema = OFF");
  const version = db.pragma("user_version", { simple: true }) as number;
  const app = db.pragma("application_id", { simple: true }) as number;
  checkMetadata(version, app);
  const actual = schemaObjects(db);
  if (
    version === 0 ? actual.length !== 0 : JSON.stringify(actual) !== expected
  ) {
    throw new WorkbenchStoreStartupError("unknown-schema");
  }
  const check = db.pragma("quick_check(1)") as { quick_check: string }[];
  const foreignKeys = db.pragma("foreign_key_check");
  if (
    check.length !== 1 ||
    check[0].quick_check !== "ok" ||
    !Array.isArray(foreignKeys) ||
    foreignKeys.length !== 0
  ) {
    throw new WorkbenchStoreStartupError("corrupt");
  }
  return version === 0 ? "new" : "v1";
}

/**
 * SQLite's read-only WAL open may create shared-memory files. Open a private copy
 * in the app-owned directory to inspect the source without touching it.
 * Copy the WAL and rollback journal when present; SQLite can rebuild the SHM
 * index on the copy. Prefer filesystem cloning where available. A changing
 * source or insufficient temporary space fails closed. Timestamp/identity checks
 * catch changes during the copy but do not make it atomic with external writers.
 */
function inspectDatabase(
  path: string,
  options: Database.Options,
): "absent" | "new" | "v1" {
  const trackedPaths = [path, path + "-wal", path + "-journal"];
  const before = trackedPaths.map(fingerprint);
  // Inspect original sidecar types but leave the source SHM and its bytes alone.
  const shm = inspectFile(path + "-shm");
  const file = inspectFile(path);
  if (file === null || file.size === 0n) {
    if (before.slice(1).some((entry) => entry !== null) || shm !== null) {
      throw new WorkbenchStoreStartupError("corrupt");
    }
    return file === null ? "absent" : "new";
  }
  const header = checkHeader(path);

  const temp = mkdtempSync(join(dirname(path), ".inspect-"));
  try {
    const copy = join(temp, "workbench.sqlite");
    const copies = [copy, copy + "-wal", copy + "-journal"];
    for (const [index, source] of trackedPaths.entries()) {
      if (before[index] !== null) {
        copyFileSync(
          source,
          copies[index],
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
        chmodSync(copies[index], 0o600);
      }
    }
    if (
      trackedPaths.some(
        (source, index) => fingerprint(source) !== before[index],
      )
    ) {
      throw new WorkbenchStoreStartupError("open-failed");
    }

    // SQLite accepts the last valid prefix. Check the entire copied WAL before
    // SQLite can hide damage and make the old checkpoint appear healthy.
    if (before[1] !== null) verifyWal(copies[1], header);

    const expected = ownedSchema(options);
    const readonly = new Database(copy, {
      ...options,
      readonly: true,
      fileMustExist: true,
    });
    try {
      return verifyDatabase(readonly, expected);
    } finally {
      readonly.close();
    }
  } finally {
    // Only the unique temporary directory for this preflight is removed.
    rmSync(temp, { recursive: true, force: true });
  }
}

function tightenPermission(path: string, mode: number): void {
  try {
    chmodSync(path, mode);
  } catch {
    // Some filesystems do not support POSIX mode bits. Newly created state is
    // still opened with restrictive creation modes wherever supported.
  }
}

function openDatabase(
  path: string,
  { nativeBinding }: Options,
): Database.Database {
  const options: Database.Options = {
    timeout: BUSY_TIMEOUT,
    ...(nativeBinding ? { nativeBinding } : {}),
  };
  let db: Database.Database | undefined;
  try {
    if (!isAbsolute(path) || path !== path.trim() || path.includes("\0")) {
      throw new WorkbenchStoreStartupError("open-failed");
    }
    const state = inspectDatabase(path, options);
    const parent = dirname(path);
    mkdirSync(parent, { mode: 0o700, recursive: true });
    if (!lstatSync(parent).isDirectory())
      throw new WorkbenchStoreStartupError("open-failed");
    // The caller provisions a dedicated app-owned database directory.
    tightenPermission(parent, 0o700);
    if (state === "absent") {
      closeSync(
        openSync(
          path,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          0o600,
        ),
      );
    }
    tightenPermission(path, 0o600);
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      if (inspectFile(path + suffix)) tightenPermission(path + suffix, 0o600);
    }
    db = new Database(path, { ...options, fileMustExist: true });
    db.pragma("trusted_schema = OFF");
    db.pragma("foreign_keys = ON");
    db.pragma(`busy_timeout = ${BUSY_TIMEOUT}`);
    if (db.pragma("journal_mode = WAL", { simple: true }) !== "wal") {
      throw new WorkbenchStoreStartupError("open-failed");
    }
    if (state !== "v1") {
      // DDL and identity are one commit. An interrupted commit is read from WAL
      // or recognized as a genuinely empty database on the next launch.
      const database = db;
      database
        .transaction(() => {
          checkMetadata(
            database.pragma("user_version", { simple: true }) as number,
            database.pragma("application_id", { simple: true }) as number,
          );
          if (schemaObjects(database).length !== 0) {
            throw new WorkbenchStoreStartupError("unknown-schema");
          }
          database.exec(schemaSql);
          database.pragma(`user_version = ${SCHEMA_VERSION}`);
          database.pragma(`application_id = ${APPLICATION_ID}`);
        })
        .immediate();
    }
    return db;
  } catch (error) {
    db?.close();
    if (error instanceof WorkbenchStoreStartupError) throw error;
    if (error instanceof WalValidationError) {
      throw new WorkbenchStoreStartupError(error.reason);
    }
    const code = errorCode(error);
    if (code === "SQLITE_NOTADB" || code?.startsWith("SQLITE_CORRUPT")) {
      throw new WorkbenchStoreStartupError("corrupt");
    }
    throw new WorkbenchStoreStartupError("open-failed");
  }
}

function connection(
  row: Omit<Connection, "canSendMessage" | "canStartSession">,
): Connection {
  return { ...row, canStartSession: false, canSendMessage: false };
}

/** Canonical JSON is used only with previously validated, bounded commands. */
function digest(command: PublicCommand): string {
  const canonical = JSON.stringify(command, (_key, value: unknown) => {
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return value;
    const fields = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(fields)
        .sort()
        .map((key) => [key, fields[key]]),
    );
  });
  return `sha256:v1:${createHash("sha256").update(canonical).digest("hex")}`;
}

function directoryIdentity(path: string) {
  try {
    const info = statSync(path, { bigint: true });
    return info.isDirectory()
      ? { device: String(info.dev), inode: String(info.ino) }
      : null;
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(
        errorCode(error) ?? "",
      )
    )
      return null;
    throw error;
  }
}

/** Check only the selected directory's metadata, without reading its contents. */
function currentDirectory(
  candidate: ResolvedDirectory,
): ResolvedDirectory | null {
  if (
    typeof candidate?.path !== "string" ||
    !isAbsolute(candidate.path) ||
    candidate.path.includes("\0")
  ) {
    return null;
  }
  try {
    const path = realpathSync.native(candidate.path);
    if (path !== candidate.path) return null;
    accessSync(path, constants.R_OK | constants.X_OK);
    const identity = directoryIdentity(path);
    if (
      identity?.device !== candidate.device ||
      identity?.inode !== candidate.inode ||
      identity === null
    ) {
      return null;
    }
    return { path, ...identity };
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(
        errorCode(error) ?? "",
      )
    )
      return null;
    throw error;
  }
}

export class WorkbenchStore {
  readonly #db: Database.Database;

  constructor(databasePath: string, options: Options = {}) {
    this.#db = openDatabase(databasePath, options);
  }

  /** Release the sole writer's native handle at coordination-process shutdown. */
  close(): void {
    if (this.#db.open) this.#db.close();
  }

  /** Return a prior result or conflict before the main process checks an expiring directory token. */
  lookupReceipt(
    requestId: unknown,
    publicPayload: unknown,
  ): Result<unknown> | null {
    const parsed = validatePublicCommand(requestId, publicPayload);
    if (!parsed.ok) return parsed;
    try {
      return this.#readReceipt(parsed.value, digest(parsed.value));
    } catch {
      return fail("STORAGE_ERROR", "本地记录暂时无法保存或读取。");
    }
  }

  registerConnection(input: unknown): Result<Connection> {
    const parsed = validateRegisterConnection(input);
    if (!parsed.ok) return parsed;
    const { requestId, name, provider } = parsed.value;
    return this.#write(
      { op: "registerConnection", ...parsed.value },
      () => {
        const id = randomUUID();
        const createdAt = new Date().toISOString();
        this.#db
          .prepare(
            "INSERT INTO connections (id, name, provider, created_at) VALUES (?, ?, ?, ?)",
          )
          .run(id, name, provider, createdAt);
        this.#event(null, "connection.registered", id, requestId, createdAt);
        return ok(
          connection({ id, name, provider, createdAt, status: "unverified" }),
        );
      },
      (value) => ({ entityId: value.id }),
    );
  }

  listConnections(): Result<Connection[]> {
    return this.#read(() =>
      ok(
        this.#db
          .prepare<[], Omit<Connection, "canSendMessage" | "canStartSession">>(
            `SELECT ${connectionColumns} FROM connections ORDER BY created_at, id`,
          )
          .all()
          .map(connection),
      ),
    );
  }

  createProject(
    input: unknown,
    resolvedDirectory: ResolvedDirectory,
  ): Result<StoredProjectSnapshot> {
    const parsed = validateCreateProject(input);
    if (!parsed.ok) return parsed;
    const { requestId, name, members } = parsed.value;
    return this.#write(
      { op: "createProject", ...parsed.value },
      () => {
        const actual = currentDirectory(resolvedDirectory);
        if (actual === null) {
          return fail(
            "DIRECTORY_UNAVAILABLE",
            "项目文件夹不可用，请重新选择。",
            "directoryToken",
          );
        }
        // Live device/inode comparison catches aliases on the active volume,
        // while a prior, now-missing path cannot reserve a recycled inode.
        const roots = this.#db
          .prepare<[], { rootPath: string }>(
            "SELECT root_path AS rootPath FROM projects",
          )
          .all();
        for (const { rootPath } of roots) {
          const existing = directoryIdentity(rootPath);
          if (
            rootPath === actual.path ||
            (existing?.device === actual.device &&
              existing.inode === actual.inode)
          ) {
            return fail(
              "PROJECT_EXISTS",
              "此文件夹已关联项目。请到“所有项目”按文件夹路径查找并打开已有项目。",
              "directoryToken",
            );
          }
        }
        const insertMember = this.#db.prepare(
          "INSERT INTO project_members (id, project_id, connection_id, name, role, joined_at) VALUES (?, ?, ?, ?, ?, ?)",
        );
        const knownConnection = this.#db.prepare(
          "SELECT 1 FROM connections WHERE id = ?",
        );
        for (const [index, member] of members.entries()) {
          if (!knownConnection.get(member.connectionId)) {
            return fail(
              "NOT_FOUND",
              "找不到所选连接。",
              `members.${index}.connectionId`,
            );
          }
        }

        const id = randomUUID();
        const createdAt = new Date().toISOString();
        const memberRows = members.map((member) => ({
          ...member,
          id: randomUUID(),
        }));
        const coordinatorMember = memberRows.find(
          (member) => member.role === "coordinator",
        );
        if (!coordinatorMember)
          throw new Error("Missing a validated coordinator");
        // The deferred composite foreign key permits this insertion order and
        // requires that the matching project and role exist before COMMIT.
        this.#db
          .prepare(
            "INSERT INTO projects (id, name, root_path, coordinator_member_id, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(id, name, actual.path, coordinatorMember.id, createdAt);
        for (const member of memberRows) {
          insertMember.run(
            member.id,
            id,
            member.connectionId,
            member.name,
            member.role,
            createdAt,
          );
        }
        this.#event(id, "project.created", id, requestId, createdAt);
        const snapshot = this.#project(id);
        if (!snapshot)
          throw new Error("Project insert was not visible in its transaction");
        return ok(snapshot);
      },
      (value) => ({
        entityId: value.project.id,
        memberIds: JSON.stringify(value.members.map((member) => member.id)),
      }),
    );
  }

  listProjects(): Result<Project[]> {
    return this.#read(() =>
      ok(
        this.#db
          .prepare<[], Project>(
            `SELECT ${projectColumns} FROM projects ORDER BY created_at, id`,
          )
          .all(),
      ),
    );
  }

  getProject(input: unknown): Result<StoredProjectSnapshot> {
    const parsed = validateGetProject(input);
    if (!parsed.ok) return parsed;
    return this.#read(() => {
      const found = this.#project(parsed.value.projectId);
      return found
        ? ok(found)
        : fail("NOT_FOUND", "找不到该项目。", "projectId");
    });
  }

  addMember(input: unknown): Result<AddMemberOutcome> {
    const parsed = validateAddMember(input);
    if (!parsed.ok) return parsed;
    const { requestId, projectId, connectionId, name, role } = parsed.value;
    return this.#write(
      { op: "addMember", ...parsed.value },
      () => {
        if (
          !this.#db
            .prepare("SELECT 1 FROM projects WHERE id = ?")
            .get(projectId)
        ) {
          return fail("NOT_FOUND", "找不到该项目。", "projectId");
        }
        const existing = this.#db
          .prepare<[string, string], Member>(
            `SELECT ${memberColumns} FROM project_members WHERE project_id = ? AND connection_id = ?`,
          )
          .get(projectId, connectionId);
        if (existing)
          return ok({
            member: existing,
            disposition: "already_member",
          } as const);
        if (
          !this.#db
            .prepare("SELECT 1 FROM connections WHERE id = ?")
            .get(connectionId)
        ) {
          return fail("NOT_FOUND", "找不到所选连接。", "connectionId");
        }
        const { count } = this.#db
          .prepare<[string], { count: number }>(
            "SELECT count(*) AS count FROM project_members WHERE project_id = ?",
          )
          .get(projectId)!;
        if (count >= MAX_MEMBERS) {
          return fail(
            "VALIDATION_ERROR",
            `每个项目最多包含 ${MAX_MEMBERS} 位成员。`,
            "connectionId",
          );
        }
        const id = randomUUID();
        const joinedAt = new Date().toISOString();
        this.#db
          .prepare(
            "INSERT INTO project_members (id, project_id, connection_id, name, role, joined_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .run(id, projectId, connectionId, name, role, joinedAt);
        this.#event(projectId, "member.added", id, requestId, joinedAt);
        return ok({
          member: {
            id,
            projectId,
            connectionId,
            name,
            role,
            joinedAt,
            sharing: "project-name-and-role",
          },
          disposition: "added",
        } as const);
      },
      (value: AddMemberOutcome) => ({
        entityId: value.member.id,
        disposition: value.disposition,
      }),
    );
  }

  listEvents(input: unknown): Result<Event[]> {
    const parsed = validateListEvents(input);
    if (!parsed.ok) return parsed;
    const { projectId, afterSeq } = parsed.value;
    return this.#read(() => {
      if (
        projectId !== null &&
        !this.#db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)
      ) {
        return fail("NOT_FOUND", "找不到该项目。", "projectId");
      }
      // IS matches this exact UUID or SQL NULL; global and project events never mix.
      const rows = this.#db
        .prepare<[string | null, number, number], Event>(
          `SELECT ${eventColumns} FROM events WHERE project_id IS ? AND seq > ? ORDER BY seq LIMIT ?`,
        )
        .all(projectId, afterSeq, PAGE_SIZE);
      return ok(rows);
    });
  }

  #read<T>(work: () => Result<T>): Result<T> {
    try {
      return work();
    } catch {
      return fail("STORAGE_ERROR", "本地记录暂时无法保存或读取。");
    }
  }

  /** Once inside the write lock, check and persist the idempotent response with its business rows. */
  #write<T>(
    command: PublicCommand,
    work: () => Result<T>,
    reference: (value: T) => {
      entityId: string;
      memberIds?: string;
      disposition?: string;
    },
  ): Result<T> {
    return this.#read(() => {
      const hash = digest(command);
      return this.#db
        .transaction(() => {
          const prior = this.#readReceipt(command, hash);
          // The stored operation matches this validated public command before
          // its operation-specific result can be restored.
          if (prior !== null) return prior as Result<T>;
          const result = work();
          if (result.ok) {
            const { entityId, memberIds, disposition } = reference(
              result.value,
            );
            this.#db
              .prepare(
                "INSERT INTO command_receipts (request_id, op, digest, entity_id, member_ids, disposition) VALUES (?, ?, ?, ?, ?, ?)",
              )
              .run(
                command.requestId,
                command.op,
                hash,
                entityId,
                memberIds ?? null,
                disposition ?? null,
              );
          }
          return result;
        })
        .immediate();
    });
  }

  #readReceipt(command: PublicCommand, hash: string): Result<unknown> | null {
    const row = this.#db
      .prepare<[string], Receipt>(
        "SELECT op, digest, entity_id, member_ids, disposition FROM command_receipts WHERE request_id = ?",
      )
      .get(command.requestId);
    if (!row) return null;
    if (row.op !== command.op || row.digest !== hash) {
      return fail(
        "CONFLICT",
        "此请求标识已用于不同的操作或内容。",
        "requestId",
      );
    }
    // F0 records are immutable. Store references, including the initial member
    // set and exact disposition, to replay results without duplicating fields.
    if (row.op === "registerConnection") {
      const item = this.#db
        .prepare<
          [string],
          Omit<Connection, "canSendMessage" | "canStartSession">
        >(`SELECT ${connectionColumns} FROM connections WHERE id = ?`)
        .get(row.entity_id);
      if (item) return ok(connection(item));
    } else if (row.op === "createProject" && row.member_ids !== null) {
      const snapshot = this.#project(row.entity_id, row.member_ids);
      if (
        snapshot &&
        snapshot.members.length ===
          (JSON.parse(row.member_ids) as unknown[]).length
      ) {
        return ok(snapshot);
      }
    } else if (row.op === "addMember" && row.disposition !== null) {
      const member = this.#db
        .prepare<[string], Member>(
          `SELECT ${memberColumns} FROM project_members WHERE id = ?`,
        )
        .get(row.entity_id);
      if (member) return ok({ member, disposition: row.disposition });
    }
    return fail("STORAGE_ERROR", "本地记录暂时无法保存或读取。");
  }

  #project(
    id: string,
    receiptMemberIds: string | null = null,
  ): StoredProjectSnapshot | null {
    const project = this.#db
      .prepare<[string], Project>(
        `SELECT ${projectColumns} FROM projects WHERE id = ?`,
      )
      .get(id);
    if (!project) return null;
    const predicate =
      receiptMemberIds === null
        ? ""
        : " AND id IN (SELECT value FROM json_each(?))";
    const bindings = receiptMemberIds === null ? [id] : [id, receiptMemberIds];
    const members = this.#db
      .prepare<string[], Member>(
        `SELECT ${memberColumns} FROM project_members WHERE project_id = ?${predicate} ORDER BY joined_at, id`,
      )
      .all(...bindings);
    return { project, members };
  }

  /** Only IDs and enumerated event metadata are persisted here. */
  #event(
    projectId: string | null,
    type: EventType,
    entityId: string,
    requestId: string,
    at: string,
  ): void {
    this.#db
      .prepare(
        "INSERT INTO events (event_id, project_id, type, entity_id, request_id, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), projectId, type, entityId, requestId, at);
  }
}
