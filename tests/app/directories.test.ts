/** Exercise window ownership and real path identity with task-local directories. */
import { mkdir, mkdtemp, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DirectoryLeases,
  inspectDirectory,
  verifyDirectory,
} from "../../src/main/directories.js";

describe("directory authorization", () => {
  let area: string;

  beforeEach(async () => {
    area = await mkdtemp(join(tmpdir(), "aw-leases-"));
  });
  afterEach(async () => {
    await rm(area, { recursive: true, force: true });
  });

  it("keeps the originally selected path and serializes bigint identity", async () => {
    const target = join(area, "target");
    await mkdir(target);
    const selectedPath = join(area, "selected");
    await symlink(target, selectedPath);
    const directory = await inspectDirectory(selectedPath);
    expect(directory).toMatchObject({
      selectedPath,
      canonicalPath: expect.stringMatching(/\/target$/),
      device: expect.stringMatching(/^\d+$/),
      inode: expect.stringMatching(/^\d+$/),
    });
    expect(await verifyDirectory(directory!)).toEqual({
      path: directory!.canonicalPath,
      device: directory!.device,
      inode: directory!.inode,
    });
  });

  it("rejects changed symlink and deleted paths while the old canonical target can still exist", async () => {
    const first = join(area, "first");
    const second = join(area, "second");
    await mkdir(first);
    await mkdir(second);
    const link = join(area, "selected");
    await symlink(first, link);
    const directory = (await inspectDirectory(link))!;
    await unlink(link);
    await symlink(second, link);
    expect(await verifyDirectory(directory)).toBeNull();
    await unlink(link);
    expect(await verifyDirectory(directory)).toBeNull();
  });

  it("binds the token to its window and distinguishes forged and expired tokens", async () => {
    let now = 100;
    const leases = new DirectoryLeases(() => now);
    const owner = Symbol();
    const directory = (await inspectDirectory(area))!;
    const { token } = leases.choose(owner, directory);
    expect(leases.resolve(owner, token)).toEqual({
      ok: true,
      value: directory,
    });
    expect(leases.resolve(Symbol(), token)).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    expect(leases.resolve(owner, "forged")).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
    now += 5 * 60 * 1000;
    expect(leases.resolve(owner, token)).toMatchObject({
      ok: false,
      error: { code: "DIRECTORY_EXPIRED" },
    });
  });

  it("invalidates selection replacement, successful consumption and owner teardown", async () => {
    const leases = new DirectoryLeases();
    const owner = Symbol();
    const directory = (await inspectDirectory(area))!;
    const first = leases.choose(owner, directory);
    const second = leases.choose(owner, directory);
    expect(leases.resolve(owner, first.token)).toMatchObject({
      ok: false,
      error: { code: "DIRECTORY_EXPIRED" },
    });
    leases.consume(owner, second.token);
    expect(leases.resolve(owner, second.token)).toMatchObject({
      ok: false,
      error: { code: "DIRECTORY_EXPIRED" },
    });
    const third = leases.choose(owner, directory);
    leases.clearOwner(owner);
    expect(leases.resolve(owner, third.token)).toMatchObject({
      ok: false,
      error: { code: "FORBIDDEN" },
    });
  });
});
