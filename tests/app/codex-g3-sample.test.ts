/**
 * The strict private G3 sample contract shared by the G3 runner and main
 * (P3 R1, review I1/I2). Synthetic files only; no profile is touched.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseStrictJson,
  readCodexG3Spec,
} from "../../src/main/codex-g3-sample.js";

const sample = {
  threadId: "019a0000-0000-7000-8000-0000000000c1",
  updatedAt: "2026-12-03T00:00:00.000Z",
  archived: "no",
  kind: "session",
};
let root: string | undefined;
afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function area() {
  root = await realpath(await mkdtemp(join(tmpdir(), "aw-g3-sample-")));
  const project = join(root, "project");
  await mkdir(project);
  return { dir: root, project };
}

async function write(path: string, text: string, mode = 0o600) {
  await writeFile(path, text, { mode });
  await chmod(path, mode);
  return createHash("sha256").update(text).digest("hex");
}

const body = (project: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: "agent-workbench-codex-g3-sample",
    version: 1,
    projectPath: project,
    samples: [sample],
    ...extra,
  });

describe("parseStrictJson", () => {
  it("parses plain JSON and rejects duplicate keys at any depth", () => {
    expect(parseStrictJson('{"a":[1,{"b":"x\\u0041"}],"c":null}')).toEqual({
      a: [1, { b: "xA" }],
      c: null,
    });
    expect(parseStrictJson('{"a":1,"a":2}')).toBeUndefined();
    expect(parseStrictJson('{"s":[{"k":1,"k":1}]}')).toBeUndefined();
    expect(parseStrictJson('{"a":1} x')).toBeUndefined();
    expect(parseStrictJson("{'a':1}")).toBeUndefined();
    expect(parseStrictJson('{"a":01}')).toBeUndefined();
    // "__proto__" is an ordinary own key, never a prototype change.
    const parsed = parseStrictJson('{"__proto__":{"x":1}}') as object;
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parseStrictJson("[[[[[[1]]]]]]")).toBeUndefined();
  });
});

describe("readCodexG3Spec", () => {
  it("binds the exact bytes of an owner-only 0600 file", async () => {
    const { dir, project } = await area();
    const file = join(dir, "g3.json");
    const sha = await write(file, body(project));
    expect(await readCodexG3Spec(file)).toEqual({
      sha256: sha,
      spec: { projectPath: project, samples: [sample] },
    });
    expect((await readCodexG3Spec(file, sha))?.sha256).toBe(sha);
    expect(await readCodexG3Spec(file, "0".repeat(64))).toBeUndefined();
  });

  it("requires exactly 0600, a regular non-link file and a bounded size", async () => {
    const { dir, project } = await area();
    for (const mode of [0o400, 0o640, 0o644, 0o700, 0o660]) {
      const file = join(dir, `${mode}.json`);
      await write(file, body(project), mode);
      expect(await readCodexG3Spec(file)).toBeUndefined();
    }
    const file = join(dir, "g3.json");
    await write(file, body(project));
    const link = join(dir, "link.json");
    await symlink(file, link);
    expect(await readCodexG3Spec(link)).toBeUndefined();
    const big = join(dir, "big.json");
    await write(big, body(project, { pad: "x".repeat(5000) }));
    expect(await readCodexG3Spec(big)).toBeUndefined();
  });

  it("rejects extra, missing or duplicated fields and duplicate samples", async () => {
    const { dir, project } = await area();
    const cases = [
      body(project, { approved: true }),
      body(project, { profile: "/tmp/x" }),
      body(project, { binary: "/bin/sh" }),
      // duplicate top-level key (the second value would win in JSON.parse)
      body(project).replace(
        '"version":1',
        '"version":1,"projectPath":"/elsewhere"',
      ),
      body(project).replace(
        '"kind":"session"',
        '"kind":"session","kind":"fork"',
      ),
      body(project, { samples: [sample, { ...sample }] }),
      body(project, {
        samples: [
          sample,
          { ...sample, threadId: sample.threadId.toUpperCase() },
        ],
      }),
      body(project, { samples: [] }),
      body(project, { samples: [null] }),
      body(project, {
        samples: Array.from({ length: 9 }, (_, i) => ({
          ...sample,
          threadId: `019a0000-0000-7000-8000-00000000000${i}`,
        })),
      }),
      body(project, { samples: [{ ...sample, extra: 1 }] }),
      body(project, { samples: [{ ...sample, threadId: "x" }] }),
      body(project, { samples: [{ ...sample, archived: "unknown" }] }),
      body(project, { samples: [{ ...sample, kind: "root" }] }),
      body(project, { samples: [{ ...sample, updatedAt: "2026-12-03" }] }),
      body(project, { version: 2 }),
      JSON.stringify({ format: "agent-workbench-codex-g3-sample", version: 1 }),
    ];
    for (const text of cases) {
      const file = join(dir, `${randomUUID()}.json`);
      await write(file, text);
      expect(await readCodexG3Spec(file), text).toBeUndefined();
    }
  });

  it("requires a canonical existing project directory", async () => {
    const { dir, project } = await area();
    const alias = join(dir, "alias");
    await symlink(project, alias);
    const plain = join(dir, "plain-file");
    await writeFile(plain, "");
    for (const projectPath of [
      alias,
      `${project}/`,
      `${project}/../project`,
      "relative",
      plain,
      join(dir, "missing"),
    ]) {
      const file = join(dir, `${randomUUID()}.json`);
      await write(file, body(projectPath));
      expect(await readCodexG3Spec(file), projectPath).toBeUndefined();
    }
  });
});
