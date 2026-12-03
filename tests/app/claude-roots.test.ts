/** Verify the only vendor call and its privacy projection on synthetic SDK rows. */
import { expect, it, vi } from "vitest";
import {
  allowedClaudeRoot,
  readClaudeRoots,
} from "../../src/catalog/claude-roots.js";

const root = "/work/A";
const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

it("onlyCallsOfficialRootList and reads no conversation metadata", async () => {
  const row = {
    sessionId: uuid,
    cwd: root,
    lastModified: 1,
    archived: false,
    get summary(): never {
      throw new Error("private sentinel");
    },
    get customTitle(): never {
      throw new Error("private sentinel");
    },
    get firstPrompt(): never {
      throw new Error("private sentinel");
    },
  };
  const list = vi.fn(async () => [row]);
  await expect(readClaudeRoots(list, root, 0, 1)).resolves.toEqual({
    rawCount: 1,
    excluded: 0,
    rows: [{ uuid, archived: "no", updatedAt: "1970-01-01T00:00:00.001Z" }],
  });
  expect(list.mock.calls).toEqual([
    [
      {
        dir: root,
        includeWorktrees: false,
        includeProgrammatic: true,
        limit: 1,
        offset: 0,
      },
    ],
  ]);
});

it("dropsForeignMetadata including other worktrees, aliases and spelling differences", async () => {
  const canonical = "/work/é";
  const second = "aaaaaaaa-bbbb-4aaa-8aaa-aaaaaaaaaaaa";
  const rows = [
    { cwd: canonical, sessionId: uuid, lastModified: 1e20 },
    { cwd: canonical, sessionId: second, archived: true, lastModified: NaN },
    ...[
      undefined,
      "é",
      "/work/é2",
      canonical + "/child",
      "/work/other-worktree",
      "/alias",
      canonical.normalize("NFD"),
    ].map((cwd) => ({ cwd, sessionId: uuid })),
    { cwd: canonical, sessionId: "not-a-uuid" },
  ];
  await expect(
    readClaudeRoots(async () => rows, canonical, 0, 25),
  ).resolves.toEqual({
    rawCount: 10,
    excluded: 8,
    rows: [
      { uuid, updatedAt: null, archived: "unknown" },
      { uuid: second, updatedAt: null, archived: "yes" },
    ],
  });
});

it("bucket200Allowed201Blocked uses NFC UTF-16 code units before a list call", async () => {
  const boundary = "/" + "a".repeat(196) + "😀e\u0301";
  expect(allowedClaudeRoot(boundary)).toBe(true);
  const list = vi.fn(async () => []);
  await readClaudeRoots(list, boundary, 0, 25);
  await expect(readClaudeRoots(list, boundary + "x", 0, 25)).rejects.toThrow();
  expect(list).toHaveBeenCalledTimes(1);
});

it("empty source observation contains only this page's zero counts", async () => {
  await expect(readClaudeRoots(async () => [], root, 0, 25)).resolves.toEqual({
    rawCount: 0,
    excluded: 0,
    rows: [],
  });
});

/** The completion protocol owns one request. These tests inject its private
 * port, SDK-read boundary and exit so no host profile or real process is used.
 */
it.each(["wrong-id", "extra-ack-field", "second-request", "valid"] as const)(
  "worker accepts only its exact completion ACK: %s",
  async (mode) => {
    const { EventEmitter } = await import("node:events");
    const { serveClaudePage } =
      await import("../../src/catalog/claude-worker.js");
    const port = new EventEmitter();
    const replied = Promise.withResolvers<unknown>();
    const transport = Object.assign(port, {
      postMessage: (msg: unknown) => replied.resolve(msg),
    });
    const exits = vi.fn((code: number): never => {
      throw Error("test utility exit " + code);
    });
    const read = vi.fn(async (id: string) => ({
      id,
      ok: true,
      rawCount: 0,
      excluded: 0,
      rows: [],
    }));
    serveClaudePage(transport, read, exits);
    const request = { id: uuid, root, offset: 0, limit: 1 };
    port.emit("message", { data: request });
    expect(await replied.promise).toEqual({
      id: uuid,
      ok: true,
      rawCount: 0,
      excluded: 0,
      rows: [],
    });
    const ack = { id: uuid, finish: true };
    const frame =
      mode === "valid"
        ? ack
        : mode === "wrong-id"
          ? { ...ack, id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }
          : mode === "extra-ack-field"
            ? { ...ack, extra: true }
            : request;
    expect(() => port.emit("message", { data: frame })).toThrow(
      "test utility exit",
    );
    expect(exits.mock.calls).toEqual([[mode === "valid" ? 0 : 1]]);
    expect(read.mock.calls).toEqual([[uuid, root, 0, 1]]);
  },
);

it("resolves only the exact installed SDK under the trusted app, with no ancestor fallback", async () => {
  const { locateClaudeSdk } =
    await import("../../src/catalog/claude-installation.js");
  const { mkdtemp, mkdir, writeFile, rm, symlink, realpath } =
    await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { pathToFileURL } = await import("node:url");
  const area = await mkdtemp(join(tmpdir(), "aw-sdk-fixture-"));
  try {
    const moduleDir = (root: string) =>
      join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk");
    async function install(root: string, version: string) {
      const dir = moduleDir(root);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version }),
      );
      await writeFile(
        join(dir, "sdk.mjs"),
        "throw Error('never import fixture');",
      );
      return join(dir, "sdk.mjs");
    }
    const app = join(area, "app"),
      resources = join(app, "dist", "catalog");
    await mkdir(resources, { recursive: true });
    const upstream = await install(area, "0.3.334");
    expect(await locateClaudeSdk(resources)).toBeNull();
    const local = await install(app, "0.3.333");
    expect(await locateClaudeSdk(resources)).toBeNull();
    await install(app, "0.3.334");
    expect(await locateClaudeSdk(resources)).toBe(
      pathToFileURL(await realpath(local)).href,
    );
    await rm(local);
    await symlink(upstream, local);
    expect(await locateClaudeSdk(resources)).toBeNull();
  } finally {
    await rm(area, { recursive: true, force: true });
  }
});
