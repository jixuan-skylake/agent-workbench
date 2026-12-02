/** Startup checks replay or preserve real SQLite WAL fixtures in private test directories. */
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkbenchStore } from "../../src/coordinator/store.js";

const WAL_HEADER_SIZE = 32;
const FIRST_FRAME_PAGE_NUMBER = 35;
const FIRST_FRAME_PAGE = 56;

let directory: string;
let path: string;
let wal: string;
let shm: string;

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "awb-wal-test-")));
  path = join(directory, "workbench.sqlite");
  wal = path + "-wal";
  shm = path + "-shm";
  const store = new WorkbenchStore(path);
  try {
    expect(
      store.registerConnection({
        requestId: randomUUID(),
        provider: "codex",
        name: "Checkpointed connection",
      }),
    ).toMatchObject({ ok: true });
  } finally {
    store.close();
  }
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** Crash after a genuine COMMIT so at least one new row exists only in the WAL. */
function leaveCommittedWal(restarted = false): Buffer {
  expect(existsSync(wal)).toBe(false);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import Database from ${JSON.stringify(import.meta.resolve("better-sqlite3"))};
      const db = new Database(${JSON.stringify(path)});
      db.pragma("wal_autocheckpoint = 0");
      const insert = db.prepare("INSERT INTO connections (id, name, provider, created_at) VALUES (?, ?, ?, ?)");
      if (${restarted}) {
        db.exec("BEGIN IMMEDIATE");
        for (let row = 0; row < 600; row++) {
          insert.run("00000000-0000-4000-8000-" + String(row).padStart(12, "0"), "Previous generation", "codex", "2026-12-02T15:00:00.000Z");
        }
        db.exec("COMMIT");
        const [checkpoint] = db.pragma("wal_checkpoint(RESTART)");
        if (checkpoint.busy !== 0 || checkpoint.log !== checkpoint.checkpointed) throw Error("Expected a full checkpoint");
      }
      db.exec("BEGIN IMMEDIATE");
      insert.run(${JSON.stringify(randomUUID())}, "Committed to WAL", "codex", "2026-12-02T16:00:00.000Z");
      db.exec("COMMIT");
      process.kill(process.pid, "SIGKILL");`,
    ],
    { encoding: "utf8" },
  );
  expect(child.signal, child.stderr).toBe("SIGKILL");
  const bytes = readFileSync(wal);
  expect(bytes.length).toBeGreaterThan(FIRST_FRAME_PAGE);
  expect(existsSync(shm)).toBe(true);
  return bytes;
}

/** Hash the complete file set so rejected databases cannot pass by keeping only the main file. */
function evidence(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(directory)
      .sort()
      .map((file) => [
        file,
        createHash("sha256")
          .update(readFileSync(join(directory, file)))
          .digest("hex"),
      ]),
  );
}

function verifyPreserved(reason: "corrupt" | "wal-unverified"): void {
  const before = evidence();
  let opened: WorkbenchStore | undefined;
  let failure: unknown;
  try {
    opened = new WorkbenchStore(path);
  } catch (error) {
    failure = error;
  } finally {
    opened?.close();
  }
  expect.soft(failure).toMatchObject({ code: "STORAGE_ERROR", reason });
  expect.soft(evidence()).toEqual(before);
}

function verifyConnections(names: string[]): void {
  const store = new WorkbenchStore(path);
  try {
    const actual = store.listConnections();
    expect(actual.ok).toBe(true);
    if (actual.ok)
      expect(actual.value.map((item) => item.name).sort()).toEqual(
        [...names].sort(),
      );
  } finally {
    store.close();
  }
}

function flipByte(offset: number): (bytes: Buffer) => Buffer {
  return (bytes) => {
    bytes[offset] ^= 0x80;
    return bytes;
  };
}

describe("WAL startup preservation", () => {
  const completeCorruptions: [string, (bytes: Buffer) => Buffer, boolean][] = [
    ["header magic", flipByte(0), false],
    ["header checksum", flipByte(24), true],
    [
      "first-frame page number",
      (bytes) => {
        expect(bytes.readUInt32BE(WAL_HEADER_SIZE)).toBeLessThan(256);
        expect(bytes.readUInt32BE(WAL_HEADER_SIZE)).toBeGreaterThan(0);
        bytes[FIRST_FRAME_PAGE_NUMBER] = 0;
        return bytes;
      },
      false,
    ],
    ["first-frame checksum", flipByte(48), true],
    ["first-frame data", flipByte(FIRST_FRAME_PAGE + 100), false],
  ];

  it.each(completeCorruptions)(
    "preserves a WAL with damaged %s",
    (_label, damage, keepShm) => {
      const committed = leaveCommittedWal();
      const changed = damage(Buffer.from(committed));
      expect(
        changed.filter((byte, offset) => byte !== committed[offset]),
      ).toHaveLength(1);
      writeFileSync(wal, changed);
      if (!keepShm) rmSync(shm);
      expect(Object.hasOwn(evidence(), basename(shm))).toBe(keepShm);
      verifyPreserved("corrupt");
    },
  );

  it("preserves a nonempty partial header as corrupt", () => {
    writeFileSync(wal, leaveCommittedWal().subarray(0, WAL_HEADER_SIZE - 1));
    verifyPreserved("corrupt");
  });

  it("preserves a truncated frame tail that cannot be classified safely", () => {
    const committed = leaveCommittedWal();
    writeFileSync(wal, committed.subarray(0, committed.length - 1));
    verifyPreserved("wal-unverified");
  });

  it("preserves an aligned old-salt tail without deciding if it is stale or damaged", () => {
    const committed = leaveCommittedWal();
    const frameSize = 24 + committed.readUInt32BE(8);
    const priorGeneration = Buffer.from(
      committed.subarray(WAL_HEADER_SIZE, WAL_HEADER_SIZE + frameSize),
    );
    priorGeneration[8] ^= 0x80;
    writeFileSync(wal, Buffer.concat([committed, priorGeneration]));
    rmSync(shm);
    verifyPreserved("wal-unverified");
  });

  it("preserves a real SQLite RESTART checkpoint's retained prior generation", () => {
    const restarted = leaveCommittedWal(true);
    const frameSize = 24 + restarted.readUInt32BE(8);
    const currentSalt = restarted.subarray(16, 24);
    const salts: boolean[] = [];
    for (
      let offset = WAL_HEADER_SIZE;
      offset < restarted.length;
      offset += frameSize
    ) {
      salts.push(
        restarted.subarray(offset + 8, offset + 16).equals(currentSalt),
      );
    }
    expect(salts[0]).toBe(true);
    expect(salts).toContain(false);
    verifyPreserved("wal-unverified");
  });

  it.each([true, false])(
    "recovers real committed state with SHM present=%s",
    (keepShm) => {
      leaveCommittedWal();
      if (!keepShm) rmSync(shm);
      verifyConnections(["Checkpointed connection", "Committed to WAL"]);
    },
  );

  it("opens a clean checkpointed database without a WAL", () => {
    expect(existsSync(wal)).toBe(false);
    verifyConnections(["Checkpointed connection"]);
  });

  it("can reopen with an empty zero-byte WAL", () => {
    writeFileSync(wal, "");
    verifyConnections(["Checkpointed connection"]);
  });

  it("can reopen with a valid header-only WAL", () => {
    writeFileSync(wal, leaveCommittedWal().subarray(0, WAL_HEADER_SIZE));
    rmSync(shm);
    verifyConnections(["Checkpointed connection"]);
  });
});
