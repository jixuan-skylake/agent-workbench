/** SQLite integration tests use private temporary databases and synthetic empty directories. */
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkbenchStore } from "../../src/coordinator/store.js";
import { validateRegisterConnection } from "../../src/shared/validation.js";
import type {
  Connection,
  CreateProject,
  Result,
} from "../../src/shared/contracts.js";

function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(`Unexpected failure: ${result.error.code}`);
  return result.value;
}

let parent: string;
let databasePath: string;
let store: WorkbenchStore;

beforeEach(() => {
  parent = realpathSync(mkdtempSync(join(tmpdir(), "awb-task1-")));
  databasePath = join(parent, "data", "workbench.sqlite");
  store = new WorkbenchStore(databasePath);
});

afterEach(() => {
  store?.close();
  rmSync(parent, { recursive: true, force: true });
});

function register(name = "Claude", provider = "claude-code"): Connection {
  return value(
    store.registerConnection({ requestId: randomUUID(), name, provider }),
  );
}

function directory(name = randomUUID()) {
  const path = join(parent, name);
  mkdirSync(path);
  const { dev, ino } = statSync(path, { bigint: true });
  return { path, device: String(dev), inode: String(ino) };
}

function projectInput(
  first = register(),
  second = register("Codex"),
): CreateProject {
  return {
    requestId: randomUUID(),
    name: " Demo ",
    directoryToken: randomUUID(),
    members: [
      { connectionId: first.id, name: " Coord ", role: "coordinator" },
      { connectionId: second.id, name: " Tester ", role: "tester" },
    ],
  };
}

describe("SQLite-backed WorkbenchStore", () => {
  it("starts empty and registers an explicitly unverified connection", () => {
    expect(value(store.listConnections())).toEqual([]);
    expect(value(store.listProjects())).toEqual([]);
    const connection = register(" Claude ");
    expect(connection).toMatchObject({
      name: "Claude",
      provider: "claude-code",
      status: "unverified",
      canStartSession: false,
      canSendMessage: false,
    });
    expect(value(store.listConnections())).toEqual([connection]);
    expect(
      value(store.listEvents({ projectId: null, afterSeq: 0 })),
    ).toMatchObject([
      {
        projectId: null,
        entityId: connection.id,
        type: "connection.registered",
      },
    ]);
  });

  it("atomically creates a project and two members with one same-project coordinator", () => {
    const input = projectInput();
    const path = directory();
    const snapshot = value(store.createProject(input, path));
    expect(snapshot.project).toMatchObject({
      name: "Demo",
      rootPath: path.path,
    });
    expect(snapshot.members).toHaveLength(2);
    const coordinators = snapshot.members.filter(
      (member) => member.role === "coordinator",
    );
    expect(coordinators).toMatchObject([
      {
        id: snapshot.project.coordinatorMemberId,
        projectId: snapshot.project.id,
        name: "Coord",
      },
    ]);
    expect(value(store.getProject({ projectId: snapshot.project.id }))).toEqual(
      snapshot,
    );
    expect(value(store.listProjects())).toEqual([snapshot.project]);
    expect(
      value(store.listEvents({ projectId: snapshot.project.id, afterSeq: 0 })),
    ).toMatchObject([
      { type: "project.created", entityId: snapshot.project.id },
    ]);
  });

  it("rejects zero or multiple coordinators, unknown connections, duplicates, and unknown fields", () => {
    const input = projectInput();
    const [coordinator, tester] = input.members;
    const root = directory();
    const badInputs = [
      { ...input, members: [] },
      {
        ...input,
        members: [
          coordinator,
          { ...tester, connectionId: coordinator.connectionId },
        ],
      },
      { ...input, shell: "example" },
    ];
    for (const bad of badInputs) {
      expect(store.createProject(bad, root)).toMatchObject({
        ok: false,
        error: { code: "VALIDATION_ERROR" },
      });
    }
    for (const members of [
      [tester],
      [coordinator, { ...tester, role: "coordinator" }],
    ]) {
      expect(store.createProject({ ...input, members }, root)).toMatchObject({
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          field: "members",
          message: expect.stringContaining("主 Agent"),
        },
      });
    }
    const unknown = {
      ...input,
      members: [coordinator, { ...tester, connectionId: randomUUID() }],
    };
    expect(store.createProject(unknown, root)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    expect(value(store.listProjects())).toEqual([]);
  });

  it("rejects overlong, non-JSON, nested, unsafe, and oversized input before storing it", () => {
    const clean = { requestId: randomUUID(), name: "Demo", provider: "codex" };
    const cyclic: { back?: unknown } = {};
    cyclic.back = cyclic;
    let getterCalls = 0;
    const cases = [
      { ...clean, name: "𠮷".repeat(81) },
      { ...clean, name: "\nDemo" },
      { ...clean, name: "Demo\u0081" },
      { ...clean, name: "Demo\u2028" },
      { ...clean, name: "Demo\u2029" },
      { ...clean, name: "a\0b" },
      { ...clean, requestId: "almost-uuid" },
      { ...clean, provider: "unsupported" },
      { ...clean, path: "文".repeat(22_000) },
      JSON.parse('{"__proto__":{}}') as unknown,
      { ...clean, extra: 1n },
      { ...clean, extra: new Map() },
      { ...clean, extra: new Set() },
      { ...clean, extra: new Uint8Array(2) },
      { ...clean, extra: Infinity },
      { ...clean, extra: cyclic },
      {
        ...clean,
        get extra() {
          getterCalls++;
          throw new Error("must not invoke");
        },
      },
    ];
    for (const invalid of cases) {
      expect(store.registerConnection(invalid)).toMatchObject({
        ok: false,
        error: { code: "VALIDATION_ERROR" },
      });
    }
    expect(getterCalls).toBe(0);
    expect(
      store.registerConnection({ ...clean, extra: [[[[[[[[[0]]]]]]]]] }),
    ).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_ERROR", message: "请求嵌套过深。" },
    });
    expect(value(store.listConnections())).toEqual([]);
    expect(
      value(store.registerConnection({ ...clean, name: "𠮷".repeat(40) })).name
        .length,
    ).toBe(80);
    const create = projectInput();
    expect(
      store.createProject(
        {
          ...create,
          members: [{ ...create.members[0], name: "𠮷".repeat(41) }],
        },
        directory(),
      ),
    ).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_ERROR", field: "members.0.name" },
    });
  });

  it.each(["汉", "𠮷"])(
    "enforces forty code points for every %s display name",
    (character) => {
      const name = character.repeat(40);
      const tooLong = character.repeat(41);
      const registration = {
        requestId: randomUUID(),
        name,
        provider: "codex",
      } as const;
      expect(validateRegisterConnection(registration)).toEqual({
        ok: true,
        value: registration,
      });
      const first = value(store.registerConnection(registration));
      const globalEvents = value(
        store.listEvents({ projectId: null, afterSeq: 0 }),
      );
      const invalidRegistration = {
        ...registration,
        requestId: randomUUID(),
        name: tooLong,
      };
      const validationError = {
        ok: false,
        error: { code: "VALIDATION_ERROR", field: "name" },
      };
      expect
        .soft(validateRegisterConnection(invalidRegistration))
        .toMatchObject(validationError);
      expect
        .soft(store.registerConnection(invalidRegistration))
        .toMatchObject(validationError);
      expect.soft(value(store.listConnections())).toEqual([first]);
      expect
        .soft(value(store.listEvents({ projectId: null, afterSeq: 0 })))
        .toEqual(globalEvents);

      const input = projectInput(first);
      const projectName = character.repeat(80);
      const projectRoot = directory();
      const initial = value(
        store.createProject({ ...input, name: projectName }, projectRoot),
      );
      expect(initial.project.name).toBe(projectName);
      const rejectedProject = {
        ...input,
        requestId: randomUUID(),
        name: character.repeat(81),
      };
      expect(store.createProject(rejectedProject, directory())).toMatchObject(
        validationError,
      );
      const projectId = initial.project.id;
      const newConnection = register("new member");
      const joining = {
        requestId: randomUUID(),
        projectId,
        connectionId: newConnection.id,
        name: tooLong,
        role: "tester",
      };
      const projectEvents = value(store.listEvents({ projectId, afterSeq: 0 }));
      expect(store.addMember(joining)).toMatchObject(validationError);
      expect(value(store.getProject({ projectId }))).toEqual(initial);
      expect(value(store.listEvents({ projectId, afterSeq: 0 }))).toEqual(
        projectEvents,
      );

      const db = new Database(databasePath, { readonly: true });
      try {
        const countReceipt = db.prepare(
          "SELECT count(*) AS count FROM command_receipts WHERE request_id = ?",
        );
        expect
          .soft(countReceipt.get(invalidRegistration.requestId))
          .toEqual({ count: 0 });
        expect(countReceipt.get(joining.requestId)).toEqual({ count: 0 });
        expect(countReceipt.get(rejectedProject.requestId)).toEqual({
          count: 0,
        });
      } finally {
        db.close();
      }
      expect(value(store.addMember({ ...joining, name })).member.name).toBe(
        name,
      );
    },
  );

  it("counts UTF-8 and JSON punctuation at the 64 KiB boundary", () => {
    const input = { requestId: randomUUID(), name: "名", provider: "codex" };
    const overhead = Buffer.byteLength(JSON.stringify(input));
    const padding = " ".repeat(64 * 1024 - overhead);
    const atLimit = { ...input, name: padding + input.name };
    expect(value(store.registerConnection(atLimit)).name).toBe("名");
    const beyond = { ...atLimit, name: atLimit.name + " " };
    expect(store.registerConnection(beyond)).toMatchObject({
      ok: false,
      error: {
        code: "VALIDATION_ERROR",
        message: expect.stringContaining("64 KiB"),
      },
    });
  });

  it("rolls back the project, first member, events and receipt if the second member insert fails", () => {
    const input = projectInput();
    const location = directory();
    const db = new Database(databasePath);
    const before = db.prepare("SELECT count(*) AS count FROM events").get();
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON project_members
      WHEN NEW.role = 'tester' BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
    try {
      expect(store.createProject(input, location)).toEqual({
        ok: false,
        error: {
          code: "STORAGE_ERROR",
          message: "本地记录暂时无法保存或读取。",
        },
      });
      expect(
        db.prepare("SELECT count(*) AS count FROM projects").get(),
      ).toEqual({ count: 0 });
      expect(
        db.prepare("SELECT count(*) AS count FROM project_members").get(),
      ).toEqual({ count: 0 });
      expect(db.prepare("SELECT count(*) AS count FROM events").get()).toEqual(
        before,
      );
      expect(
        store.lookupReceipt(input.requestId, { op: "createProject", ...input }),
      ).toBeNull();
    } finally {
      db.exec("DROP TRIGGER fail_second").close();
    }
    expect(value(store.createProject(input, location)).members).toHaveLength(2);
  });

  it("reads normalized, order-stable receipts and rejects reused IDs with different payloads", () => {
    const input = projectInput();
    const location = directory();
    const first = value(store.createProject(input, location));
    const retry = {
      members: input.members,
      directoryToken: input.directoryToken,
      name: "Demo",
      requestId: input.requestId,
    };
    rmSync(location.path, { recursive: true });
    expect(value(store.createProject(retry, location))).toEqual(first);
    const receipt = store.lookupReceipt(input.requestId, {
      ...retry,
      op: "createProject",
    });
    expect(receipt).toEqual({ ok: true, value: first });
    for (const conflicting of [
      { ...retry, name: "Other" },
      { ...retry, members: [...retry.members].reverse() },
    ]) {
      expect(store.createProject(conflicting, location)).toMatchObject({
        ok: false,
        error: { code: "CONFLICT" },
      });
    }
    expect(
      value(store.listEvents({ projectId: first.project.id, afterSeq: 0 })),
    ).toHaveLength(1);
  });

  it("keeps coordinator and member identities when adding or duplicate-adding a connection and reopening", () => {
    const root = directory();
    const initial = value(store.createProject(projectInput(), root));
    const { id: projectId } = initial.project;
    const newConnection = register("DeepSeek", "deepseek-harness");
    const unknownProject = {
      requestId: randomUUID(),
      projectId: randomUUID(),
      connectionId: newConnection.id,
      name: "Implementer",
      role: "implementer",
    };
    expect(store.addMember(unknownProject)).toMatchObject({
      ok: false,
      error: { code: "NOT_FOUND" },
    });
    const input = { ...unknownProject, requestId: randomUUID(), projectId };
    expect(store.addMember({ ...input, role: "coordinator" })).toMatchObject({
      ok: false,
      error: { code: "VALIDATION_ERROR" },
    });
    const added = value(store.addMember(input));
    expect(added).toMatchObject({
      disposition: "added",
      member: { name: "Implementer", role: "implementer" },
    });
    const dup = {
      ...input,
      requestId: randomUUID(),
      name: "Unadopted",
      role: "reviewer",
    };
    expect(value(store.addMember(dup))).toEqual({
      disposition: "already_member",
      member: added.member,
    });
    store.close();
    store = new WorkbenchStore(databasePath);
    const reopened = value(store.getProject({ projectId }));
    expect(reopened.project).toEqual(initial.project);
    expect(reopened.members).toHaveLength(3);
    expect(reopened.members).toEqual(
      expect.arrayContaining([...initial.members, added.member]),
    );
    expect(value(store.addMember(input))).toEqual(added);
    expect(value(store.addMember(dup))).toEqual({
      disposition: "already_member",
      member: added.member,
    });
    expect(
      value(store.listEvents({ projectId, afterSeq: 0 })).map(
        (event) => event.type,
      ),
    ).toEqual(["project.created", "member.added"]);
  });

  it("replays the creation-time snapshot after a later member joins", () => {
    const input = projectInput();
    const root = directory();
    const initial = value(store.createProject(input, root));
    const added = value(
      store.addMember({
        requestId: randomUUID(),
        projectId: initial.project.id,
        connectionId: register("Antigravity", "antigravity").id,
        name: "Reviewer",
        role: "reviewer",
      }),
    );
    expect(
      value(store.getProject({ projectId: initial.project.id })).members,
    ).toContainEqual(added.member);
    expect(value(store.createProject(input, root))).toEqual(initial);
    expect(
      store.lookupReceipt(input.requestId, { op: "createProject", ...input }),
    ).toEqual({
      ok: true,
      value: initial,
    });
    expect(
      store.registerConnection({
        requestId: input.requestId,
        name: "Other",
        provider: "codex",
      }),
    ).toMatchObject({
      ok: false,
      error: { code: "CONFLICT" },
    });
  });

  it("caps cumulative members and isolates paged events by project and cursor", () => {
    const first = value(
      store.createProject(projectInput(), directory()),
    ).project;
    const second = value(
      store.createProject(projectInput(), directory()),
    ).project;
    for (let index = 0; index < 103; index++) {
      const connection = register(`Tester ${index}`);
      if (index < 31) {
        const result = store.addMember({
          requestId: randomUUID(),
          projectId: first.id,
          connectionId: connection.id,
          name: "Tester",
          role: "tester",
        });
        if (index < 30) expect(result.ok).toBe(true);
        else
          expect(result).toMatchObject({
            ok: false,
            error: { code: "VALIDATION_ERROR" },
          });
      }
    }
    const page = value(store.listEvents({ projectId: null, afterSeq: 0 }));
    const next = value(
      store.listEvents({ projectId: null, afterSeq: page[99].seq }),
    );
    expect(page).toHaveLength(100);
    expect(next).toHaveLength(7);
    expect([...page, ...next].every((event) => event.projectId === null)).toBe(
      true,
    );
    expect(new Set([...page, ...next].map((event) => event.seq)).size).toBe(
      107,
    );
    expect(
      value(store.listEvents({ projectId: first.id, afterSeq: 0 })),
    ).toHaveLength(31);
    expect(
      value(store.listEvents({ projectId: second.id, afterSeq: 0 })),
    ).toHaveLength(1);
    expect(
      store.listEvents({ projectId: randomUUID(), afterSeq: 0 }),
    ).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    for (const afterSeq of [-1, 1.2, Number.MAX_SAFE_INTEGER + 1]) {
      expect(store.listEvents({ projectId: null, afterSeq })).toMatchObject({
        ok: false,
        error: { code: "VALIDATION_ERROR" },
      });
    }
  });

  it("enforces project and role references even when writes bypass the store", () => {
    const first = value(store.createProject(projectInput(), directory()));
    const second = value(store.createProject(projectInput(), directory()));
    const db = new Database(databasePath);
    try {
      db.pragma("foreign_keys = ON");
      const id = first.project.id;
      const secondCoordinator = second.project.coordinatorMemberId;
      const tester = first.members.find((member) => member.role === "tester")!;
      const reassign = db.prepare(
        "UPDATE projects SET coordinator_member_id = ? WHERE id = ?",
      );
      expect(() => reassign.run(secondCoordinator, id)).toThrow(/FOREIGN KEY/);
      expect(() => reassign.run(tester.id, id)).toThrow(/FOREIGN KEY/);
      expect(() =>
        db
          .prepare(
            "UPDATE projects SET coordinator_role = 'tester', coordinator_member_id = ? WHERE id = ?",
          )
          .run(tester.id, id),
      ).toThrow(/CHECK/);
      expect(() =>
        db
          .prepare(
            "UPDATE project_members SET role = 'coordinator' WHERE id = ?",
          )
          .run(tester.id),
      ).toThrow(/UNIQUE/);
      expect(() =>
        db
          .prepare("DELETE FROM project_members WHERE id = ?")
          .run(first.project.coordinatorMemberId),
      ).toThrow(/FOREIGN KEY/);
    } finally {
      db.close();
    }
  });

  it("uses private permissions, preserves paths, and ignores identities belonging to missing old directories", () => {
    const root = directory();
    const snapshot = value(store.createProject(projectInput(), root));
    expect(store.createProject(projectInput(), root)).toMatchObject({
      ok: false,
      error: {
        code: "PROJECT_EXISTS",
        field: "directoryToken",
        message: expect.stringMatching(/所有项目.*文件夹.*打开/),
      },
    });
    rmSync(root.path, { recursive: true });
    const next = directory();
    expect(
      value(store.createProject(projectInput(), next)).project.rootPath,
    ).toBe(next.path);
    expect(
      value(store.getProject({ projectId: snapshot.project.id })).project
        .rootPath,
    ).toBe(root.path);
    if (process.platform !== "win32") {
      expect(statSync(databasePath).mode & 0o777).toBe(0o600);
      expect(statSync(join(parent, "data")).mode & 0o777).toBe(0o700);
    }
  });

  it("rejects a current inode alias even when its canonical path differs from the saved path", () => {
    const original = directory();
    value(store.createProject(projectInput(), original));
    const moved = join(parent, "moved");
    renameSync(original.path, moved);
    symlinkSync(moved, original.path, "dir");
    const result = store.createProject(projectInput(), {
      ...original,
      path: moved,
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "PROJECT_EXISTS",
        field: "directoryToken",
        message: expect.stringMatching(/所有项目.*文件夹.*打开/),
      },
    });
    expect(value(store.listProjects())).toHaveLength(1);
  });

  it.each(["corrupt", "future", "foreign", "unversioned", "wrong-schema"])(
    "rejects a %s database without changing its bytes or creating WAL/SHM",
    (scenario) => {
      const target = join(parent, `${scenario}.sqlite`);
      if (scenario === "corrupt") {
        writeFileSync(target, "not a SQLite db");
      } else {
        const db = new Database(target);
        db.pragma("journal_mode = WAL");
        db.exec(
          "CREATE TABLE foreign_data(value TEXT); INSERT INTO foreign_data VALUES('keep me')",
        );
        if (scenario !== "unversioned") {
          db.pragma(`user_version = ${scenario === "future" ? 2 : 1}`);
          db.pragma(
            `application_id = ${scenario === "foreign" ? 0x11111111 : 0x41574231}`,
          );
        }
        db.close();
      }
      const before = readFileSync(target);
      expect(() => new WorkbenchStore(target)).toThrow();
      expect(readFileSync(target)).toEqual(before);
      for (const suffix of ["-wal", "-shm"])
        expect(existsSync(target + suffix)).toBe(false);
    },
  );

  it.each(["valid", "future", "foreign"])(
    "handles a %s transaction committed to WAL by an abruptly exiting writer",
    (scenario) => {
      const modulePath = import.meta.resolve("better-sqlite3");
      const recoveryId = randomUUID();
      store.close();
      const child = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import Database from ${JSON.stringify(modulePath)};
          const db = new Database(${JSON.stringify(databasePath)});
          db.pragma("wal_autocheckpoint = 0");
          db.exec("BEGIN IMMEDIATE");
          if (${JSON.stringify(scenario)} === "future") db.pragma("user_version = 2");
          else if (${JSON.stringify(scenario)} === "foreign") db.pragma("application_id = 0x22222222");
          else db.prepare("INSERT INTO connections (id, name, provider, created_at) VALUES (?, ?, ?, ?)")
            .run(${JSON.stringify(recoveryId)}, "Recovered", "codex", "2026-12-02T00:00:00.000Z");
          db.exec("COMMIT");
          process.kill(process.pid, "SIGKILL");`,
        ],
        { encoding: "utf8" },
      );
      expect(child.signal, child.stderr).toBe("SIGKILL");
      const wal = databasePath + "-wal";
      const shm = databasePath + "-shm";
      const mainBefore = readFileSync(databasePath);
      const walBefore = readFileSync(wal);
      expect(mainBefore.readUInt32BE(60)).toBe(1);
      expect(mainBefore.readUInt32BE(68)).toBe(0x41574231);
      expect(walBefore.length).toBeGreaterThan(32);
      // An unclean exit can leave a WAL without its disposable index.
      rmSync(shm);
      if (scenario === "valid") {
        store = new WorkbenchStore(databasePath);
        expect(value(store.listConnections())).toMatchObject([
          { id: recoveryId, name: "Recovered" },
        ]);
      } else {
        const reason =
          scenario === "future" ? "schema-newer" : "unknown-schema";
        expect(() => new WorkbenchStore(databasePath)).toThrow(
          expect.objectContaining({
            code: "STORAGE_ERROR",
            reason,
          }),
        );
        expect(readFileSync(databasePath)).toEqual(mainBefore);
        expect(readFileSync(wal)).toEqual(walBefore);
        expect(existsSync(shm)).toBe(false);
      }
      expect(
        readdirSync(join(parent, "data")).some((name) =>
          name.startsWith(".inspect-"),
        ),
      ).toBe(false);
    },
  );

  it.each(["zero-byte", "empty-sqlite"])(
    "initializes an interrupted %s database",
    (scenario) => {
      const target = join(parent, `${scenario}.sqlite`);
      if (scenario === "zero-byte") writeFileSync(target, "");
      else {
        const db = new Database(target);
        db.exec("VACUUM");
        db.close();
      }
      const recovered = new WorkbenchStore(target);
      try {
        expect(value(recovered.listConnections())).toEqual([]);
        expect(value(recovered.listProjects())).toEqual([]);
      } finally {
        recovered.close();
      }
    },
  );
});
