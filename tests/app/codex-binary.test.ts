/**
 * Component identity gate for the pinned Codex CLI (V1.2 / design V3 §4). The
 * whitelist values are the measured bundled-component evidence
 * (OFFICIAL-BUNDLED-BINARY-IDENTITY.json / -SIGNATURE.json). Every file
 * system, hash and external tool call goes to an in-memory fake: the
 * real official binary is never read, hashed, signed-checked or executed.
 */
import { describe, expect, it, vi } from "vitest";
import {
  CODEX_COMPONENT,
  CodexComponentGate,
  createCodexSystem,
  parseCodesignTeam,
  type CodexComponent,
  type CodexSystem,
  type PathStat,
} from "../../src/catalog/codex-binary.js";

// Exercise the production tool adapter without executing a system utility.
// Unexpected commands are recorded and fail, even on the original client.
const execute = vi.hoisted(() =>
  vi.fn(
    (
      file: string,
      args: string[],
      _options: unknown,
      done: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      if (file !== "/usr/bin/codesign")
        return done(new Error("unexpected command"), "", "");
      done(null, "", args[0] === "-dv" ? "TeamIdentifier=2DC432GLL2\n" : "");
    },
  ),
);
vi.mock("node:child_process", () => ({ execFile: execute }));

const uid = 501;
const component: CodexComponent = {
  appRoot: "/Fake/ChatGPT.app",
  bundle: "/Fake/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app",
  executable:
    "/Fake/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  version: "0.171.0-alpha.13",
  sha256: "a".repeat(64),
  size: 1234n,
  teamId: "2DC432GLL2",
};
const chain = [
  "/Fake/ChatGPT.app",
  "/Fake/ChatGPT.app/Contents",
  "/Fake/ChatGPT.app/Contents/Resources",
  "/Fake/ChatGPT.app/Contents/Resources/codex-cli",
  "/Fake/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app",
  "/Fake/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents",
  "/Fake/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
];

function stat(
  kind: PathStat["kind"],
  ino: number,
  extra: Partial<PathStat> = {},
): PathStat {
  return {
    kind,
    mode: kind === "directory" ? 0o755 : 0o755,
    uid: 0,
    dev: 1n,
    ino: BigInt(ino),
    size: kind === "file" ? 1234n : 64n,
    mtimeNs: 1_000_000_000_000n,
    ctimeNs: 1_700_000_000_000_000_000n,
    ...extra,
  };
}

function fakeSystem() {
  const files = new Map<string, PathStat>();
  chain.forEach((path, index) =>
    files.set(path, stat("directory", 10 + index)),
  );
  files.set(component.executable, stat("file", 99));
  const calls = { hash: 0, codesign: 0 };
  const state = {
    digest: component.sha256,
    codesign: { strict: true, teamId: "2DC432GLL2" } as {
      strict: boolean;
      teamId: string | null;
    } | null,
    duringHash: undefined as (() => void) | undefined,
  };
  const system: CodexSystem = {
    uid: () => uid,
    lstat: async (path) => {
      const value = files.get(path);
      return value ? { ...value } : null;
    },
    realpath: async (path) => (files.has(path) ? path : null),
    sha256: async () => {
      calls.hash++;
      state.duringHash?.();
      return state.digest;
    },
    codesign: async () => {
      calls.codesign++;
      return state.codesign;
    },
  };
  return { system, files, calls, state };
}

describe("pinned component", () => {
  it("pins the measured bundled CLI identity", () => {
    expect(CODEX_COMPONENT).toEqual({
      appRoot: "/Applications/ChatGPT.app",
      bundle:
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app",
      executable:
        "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
      version: "0.171.0-alpha.13",
      sha256:
        "3b6d00deea5fabc50ad34be1872b8e4ead1638d23c68fabb7837edc07f0cf1e0",
      size: 298_723_264n,
      teamId: "2DC432GLL2",
    });
    expect(Object.isFrozen(CODEX_COMPONENT)).toBe(true);
  });
});

describe("identity gate", () => {
  it("accepts the pinned metadata, hash and strict signature", async () => {
    const f = fakeSystem();
    const verdict = await new CodexComponentGate(f.system, component).verify();
    expect(verdict.ok).toBe(true);
    expect(f.calls).toEqual({ hash: 1, codesign: 1 });
  });

  it("uses only the signature verifier, without sampling unrelated processes", async () => {
    execute.mockClear();
    const { system } = fakeSystem();
    const native = createCodexSystem();
    const gate = new CodexComponentGate(
      {
        ...native,
        uid: system.uid,
        lstat: system.lstat,
        sha256: system.sha256,
      },
      component,
    );
    const verdict = await gate.verify();
    expect(verdict.ok).toBe(true);
    expect((await gate.verify()).ok).toBe(true);
    expect(execute.mock.calls.map(([file, args]) => [file, args])).toEqual([
      ["/usr/bin/codesign", ["--verify", "--strict", component.bundle]],
      ["/usr/bin/codesign", ["-dv", component.bundle]],
    ]);
    expect(native).not.toHaveProperty("processes");
    expect(verdict).not.toHaveProperty("oldImageGuard");
  });

  it("caches only a proof for identical file and directory metadata", async () => {
    const f = fakeSystem();
    const gate = new CodexComponentGate(f.system, component);
    expect((await gate.verify()).ok).toBe(true);
    expect((await gate.verify()).ok).toBe(true);
    expect(f.calls.hash).toBe(1);
    for (const change of [
      { mtimeNs: 2n },
      { ctimeNs: 1_700_000_000_000_000_001n },
      { ino: 100n },
      { dev: 2n },
    ]) {
      f.files.set(component.executable, {
        ...f.files.get(component.executable)!,
        ...change,
      });
      expect(
        (await gate.verify()).ok,
        JSON.stringify(change, (_, v) => String(v)),
      ).toBe(true);
    }
    expect(f.calls.hash).toBe(5);
    // A directory in the chain changing also invalidates the proof.
    f.files.set(chain[4]!, { ...f.files.get(chain[4]!)!, mtimeNs: 7n });
    expect((await gate.verify()).ok).toBe(true);
    expect(f.calls).toMatchObject({ hash: 6, codesign: 6 });
  });

  it("never caches a failure as a pass", async () => {
    const f = fakeSystem();
    const gate = new CodexComponentGate(f.system, component);
    f.state.digest = "b".repeat(64);
    expect(await gate.verify()).toMatchObject({
      ok: false,
      reason: "endpoint-unavailable",
      detail: "hash",
    });
    expect(await gate.verify()).toMatchObject({ ok: false, detail: "hash" });
    expect(f.calls.hash).toBe(2);
    f.state.digest = component.sha256;
    expect((await gate.verify()).ok).toBe(true);
    expect(f.calls.hash).toBe(3);
  });

  it("rejects unsafe metadata anywhere on the path", async () => {
    const cases: Array<[string, string, Partial<PathStat> | null]> = [
      ["executable symlink", component.executable, { kind: "symlink" }],
      ["executable directory", component.executable, { kind: "directory" }],
      ["executable group-writable", component.executable, { mode: 0o775 }],
      ["executable other-writable", component.executable, { mode: 0o757 }],
      ["executable foreign owner", component.executable, { uid: 502 }],
      ["executable size", component.executable, { size: 1235n }],
      ["executable missing", component.executable, null],
      ["app root symlink", chain[0]!, { kind: "symlink" }],
      ["inner dir group-writable", chain[3]!, { mode: 0o775 }],
      ["inner dir foreign owner", chain[5]!, { uid: 502 }],
      ["inner dir file", chain[6]!, { kind: "file" }],
      ["inner dir missing", chain[2]!, null],
    ];
    for (const [name, path, change] of cases) {
      const f = fakeSystem();
      if (change === null) f.files.delete(path);
      else f.files.set(path, { ...f.files.get(path)!, ...change });
      expect(
        await new CodexComponentGate(f.system, component).verify(),
        name,
      ).toMatchObject({
        ok: false,
        reason: "endpoint-unavailable",
        detail: "metadata",
      });
      expect(f.calls.hash, name).toBe(0);
    }
    // The current user may own the component.
    const own = fakeSystem();
    own.files.set(component.executable, {
      ...own.files.get(component.executable)!,
      uid,
    });
    expect(
      (await new CodexComponentGate(own.system, component).verify()).ok,
    ).toBe(true);
  });

  it("rejects a failed, unsigned or foreign-team signature", async () => {
    for (const codesign of [
      null,
      { strict: false, teamId: "2DC432GLL2" },
      { strict: true, teamId: null },
      { strict: true, teamId: "AAAAAAAAAA" },
    ]) {
      const f = fakeSystem();
      f.state.codesign = codesign;
      expect(
        await new CodexComponentGate(f.system, component).verify(),
      ).toMatchObject({
        ok: false,
        detail: "signature",
      });
    }
  });

  it("fails closed when the file changes while it is being hashed", async () => {
    const f = fakeSystem();
    const gate = new CodexComponentGate(f.system, component);
    f.state.duringHash = () =>
      f.files.set(component.executable, {
        ...f.files.get(component.executable)!,
        mtimeNs: 9n,
      });
    expect(await gate.verify()).toMatchObject({ ok: false, detail: "changed" });
    f.state.duringHash = undefined;
    expect((await gate.verify()).ok).toBe(true);
    expect(f.calls.hash).toBe(2);
  });

  it("checks for an unchanged identity from metadata alone", async () => {
    const f = fakeSystem();
    const gate = new CodexComponentGate(f.system, component);
    const verdict = await gate.verify();
    if (!verdict.ok) throw new Error("expected pass");
    expect(await gate.unchanged(verdict.identity)).toBe(true);
    f.files.set(chain[1]!, { ...f.files.get(chain[1]!)!, ctimeNs: 5n });
    expect(await gate.unchanged(verdict.identity)).toBe(false);
    expect(f.calls.hash).toBe(1);
  });
});

describe("system output parsers", () => {
  it("extracts only a well-formed TeamIdentifier", () => {
    expect(
      parseCodesignTeam(
        "Executable=/x\nIdentifier=com.openai.codex\nTeamIdentifier=2DC432GLL2\nSealed Resources version=2\n",
      ),
    ).toBe("2DC432GLL2");
    expect(parseCodesignTeam("TeamIdentifier=not set\n")).toBe(null);
    expect(
      parseCodesignTeam(
        "TeamIdentifier=2DC432GLL2\nTeamIdentifier=AAAAAAAAAA\n",
      ),
    ).toBe(null);
    expect(parseCodesignTeam("")).toBe(null);
  });
});
