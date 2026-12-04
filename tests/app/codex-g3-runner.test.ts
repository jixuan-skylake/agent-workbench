/**
 * G3 orchestration order and identity decisions with injected steps (P3 R1,
 * review I1/I2/I3). Nothing real runs: the steps are counters. The point is
 * that an invalid sample causes zero profile metadata capture, zero evidence
 * writes and zero launches, and that a visible row only confirms a sample
 * when its short label is unique among all loaded rows and the trusted main
 * process confirms the exact full id.
 */
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PartialLaunchError } from "../ui/codex-app-lifecycle.ts";
import {
  captureCodexProfileMetadata,
  type BaselineFs,
  type CodexProfileCapture,
} from "../ui/codex-g3-baseline.ts";
import {
  decideSample,
  runCodexG3,
  type G3Steps,
} from "../ui/codex-g3-runner.ts";

const sample = {
  threadId: "019a0000-0000-7000-8000-0000000000c1",
  updatedAt: "2026-12-03T00:00:00.000Z",
  archived: "no" as const,
  kind: "session" as const,
};
const bound = {
  sha256: "b".repeat(64),
  spec: { projectPath: "/approved/project", samples: [sample] },
};
const launchId = "11111111-1111-4111-8111-111111111111";
const complete: CodexProfileCapture = {
  complete: true,
  problems: [],
  metadata: {
    rootListed: true,
    sqlite: [
      {
        name: "state_5.sqlite",
        kind: "file",
        dev: "1",
        ino: "2",
        size: "0",
        mtimeNs: "0",
        mode: 0o600,
      },
    ],
    config: null,
    installationId: null,
    systemSkills: null,
    systemSkillEntries: [],
  },
};

const okQuit = {
  productQuit: true,
  reason: "ok" as const,
  requestDelivered: true,
  exited: true,
  code: 0,
  signal: null,
};

function steps(overrides: Partial<G3Steps> = {}) {
  const calls: string[] = [];
  const base: G3Steps = {
    readSpec: async () => {
      calls.push("readSpec");
      return bound;
    },
    capture: async () => {
      calls.push("capture");
      return complete;
    },
    createEvidence: async () => {
      calls.push("createEvidence");
      return {
        write: async (name) => {
          calls.push(`write:${name}`);
        },
      };
    },
    launch: async () => {
      calls.push("launch");
      return {
        launchId,
        construct: async () => ({
          kind: "g3-candidate",
          specSha256: bound.sha256,
          launchId,
        }),
        observe: async () => {
          calls.push("observe");
          return [
            {
              prefixRows: 1,
              mainMatched: true,
              row: {
                updatedAt: sample.updatedAt,
                archived: "no",
                kind: "session",
              },
            },
          ];
        },
        revoke: async () => {
          calls.push("revoke");
          return { rows: 0, mainMisses: 1 };
        },
        quit: async () => {
          calls.push("quit");
          return okQuit;
        },
        cleanup: async () => {
          calls.push("cleanup");
        },
      };
    },
  };
  return { calls, steps: { ...base, ...overrides } };
}

describe("runCodexG3", () => {
  it("captures, writes and launches nothing for an invalid sample", async () => {
    const { calls, steps: s } = steps({
      readSpec: async () => {
        calls.push("readSpec");
        return undefined;
      },
    });
    const report = await runCodexG3("/private/g3.json", s);
    expect(report.verdict).toBe("NOT RUN");
    expect(report.reason).toBe("invalid-sample");
    expect(calls).toEqual(["readSpec"]);
  });

  it("does not launch when the before baseline is incomplete", async () => {
    const { calls, steps: s } = steps({
      capture: async () => {
        calls.push("capture");
        return { ...complete, complete: false, problems: ["root-unreadable"] };
      },
    });
    const report = await runCodexG3("/private/g3.json", s);
    expect(report).toMatchObject({
      verdict: "NOT RUN",
      reason: "baseline-incomplete",
    });
    expect(calls).not.toContain("launch");
    expect(calls).toContain("write:before");
  });

  it("passes only with confirmed samples, a cleared revoke, an observed exit and an unchanged sample", async () => {
    const { calls, steps: s } = steps();
    const report = await runCodexG3("/private/g3.json", s);
    expect(report.verdict).toBe("PASS");
    expect(report.samples).toEqual(["confirmed"]);
    expect(calls).toEqual([
      "readSpec",
      "createEvidence",
      "capture",
      "write:before",
      "launch",
      "observe",
      "revoke",
      "quit",
      "capture",
      "write:after",
      "readSpec",
      "write:report",
    ]);
  });

  it("refuses a sample changed after binding", async () => {
    let reads = 0;
    const { steps: s } = steps({
      readSpec: async () =>
        ++reads === 1 ? bound : { ...bound, sha256: "c".repeat(64) },
    });
    const report = await runCodexG3("/private/g3.json", s);
    expect(report.verdict).toBe("FAIL");
    expect(report.sampleUnchanged).toBe(false);
  });

  it("refuses a construct bound to other content", async () => {
    const { calls, steps: s } = steps();
    const launch = s.launch;
    s.launch = async (b) => {
      const session = await launch(b);
      return {
        ...session,
        construct: async () => ({ kind: "off" as const }),
      };
    };
    const report = await runCodexG3("/private/g3.json", s);
    expect(report).toMatchObject({
      verdict: "NOT RUN",
      reason: "construct-mismatch",
    });
    expect(calls).not.toContain("observe");
    expect(calls).toContain("quit");
  });

  it.each([undefined, "22222222-2222-4222-8222-222222222222"])(
    "still quits and records a construct with matching sample but launch marker %s",
    async (observedLaunchId) => {
      const { calls, steps: s } = steps();
      const launch = s.launch;
      s.launch = async (b) => ({
        ...(await launch(b)),
        construct: async () => ({
          kind: "g3-candidate",
          specSha256: b.sha256,
          launchId: observedLaunchId,
        }),
      });
      const report = await runCodexG3("/private/g3.json", s);
      expect(report).toMatchObject({
        verdict: "NOT RUN",
        reason: "construct-mismatch",
        appQuit: okQuit,
      });
      expect(calls).not.toContain("observe");
      expect(calls).toContain("quit");
      expect(calls).not.toContain("cleanup");
      expect(calls).toContain("write:report");
    },
  );

  it("keeps the trace and labels the after snapshot when exit is unconfirmed", async () => {
    const { calls, steps: s } = steps();
    const launch = s.launch;
    s.launch = async (b) => {
      const session = await launch(b);
      return {
        ...session,
        observe: async () => {
          throw new Error("ui");
        },
        quit: async () => ({
          ...okQuit,
          productQuit: false,
          reason: "timeout" as const,
          exited: false,
          code: null,
        }),
      };
    };
    const report = await runCodexG3("/private/g3.json", s);
    expect(report.verdict).toBe("UNKNOWN");
    expect(report.appQuit).toMatchObject({ productQuit: false, exited: false });
    expect(report.trace).toContain("observe-error");
    expect(calls).toContain("cleanup");
    expect(calls).toContain("write:after");
  });

  it("never passes an app that exited abnormally after the request", async () => {
    // The old runner looked only at "exitObserved" and signed this as PASS.
    const { calls, steps: s } = steps();
    const launch = s.launch;
    s.launch = async (b) => ({
      ...(await launch(b)),
      quit: async () => ({
        ...okQuit,
        exitObserved: true,
        productQuit: false,
        reason: "abnormal-exit" as const,
        code: 7,
      }),
    });
    const report = await runCodexG3("/private/g3.json", s);
    expect(report.verdict).toBe("FAIL");
    expect(report.appQuit).toMatchObject({ code: 7, productQuit: false });
    // The process did exit: no cleanup kill is needed or claimed.
    expect(calls).not.toContain("cleanup");
  });

  it("does not sign a delivery failure even if the app then exited with 0", async () => {
    const { steps: s } = steps();
    const launch = s.launch;
    s.launch = async (b) => ({
      ...(await launch(b)),
      quit: async () => ({
        ...okQuit,
        productQuit: false,
        reason: "delivery-failed" as const,
        requestDelivered: false,
      }),
    });
    expect((await runCodexG3("/private/g3.json", s)).verdict).toBe("UNKNOWN");
  });

  it("records a partial launch and its cleanup, then still takes the after snapshot", async () => {
    const { calls, steps: s } = steps({
      launch: async () => {
        calls.push("launch");
        throw new PartialLaunchError(
          { exitObserved: true, code: null, signal: "SIGKILL" },
          new Error("no window"),
        );
      },
    });
    const report = await runCodexG3("/private/g3.json", s);
    expect(report.verdict).toBe("UNKNOWN");
    expect(report.trace).toContain("partial-launch");
    expect(report.partialLaunch).toEqual({
      exitObserved: true,
      code: null,
      signal: "SIGKILL",
    });
    expect(calls).toContain("write:after");
  });

  it("does not pass when revoke leaves rows or main still matches", async () => {
    const { steps: s } = steps();
    const launch = s.launch;
    s.launch = async (b) => ({
      ...(await launch(b)),
      revoke: async () => ({ rows: 1, mainMisses: 0 }),
    });
    expect((await runCodexG3("/private/g3.json", s)).verdict).toBe("FAIL");
  });

  it("is UNKNOWN when the after baseline is incomplete", async () => {
    let captures = 0;
    const { steps: s } = steps({
      capture: async () =>
        ++captures === 1
          ? complete
          : { ...complete, complete: false, problems: ["skills-unreadable"] },
    });
    expect((await runCodexG3("/private/g3.json", s)).verdict).toBe("UNKNOWN");
  });
});

describe("decideSample", () => {
  const row = { updatedAt: sample.updatedAt, archived: "no", kind: "session" };

  it("confirms only a unique short label that main confirms by full id", () => {
    expect(
      decideSample({ prefixRows: 1, mainMatched: true, row }, sample),
    ).toBe("confirmed");
  });

  it("never confirms attributes through a same-prefix collision", () => {
    // Another full id shares the label prefix: attributes stay unconfirmed
    // even if one of the rows has the expected attributes.
    expect(decideSample({ prefixRows: 2, mainMatched: true }, sample)).toBe(
      "ambiguous-prefix",
    );
    expect(decideSample({ prefixRows: 2, mainMatched: false }, sample)).toBe(
      "ambiguous-prefix",
    );
  });

  it("distinguishes a missing target, a same-prefix stand-in and other attributes", () => {
    expect(decideSample({ prefixRows: 0, mainMatched: false }, sample)).toBe(
      "missing",
    );
    // Only a different thread with the same prefix is visible.
    expect(
      decideSample({ prefixRows: 1, mainMatched: false, row }, sample),
    ).toBe("not-published");
    expect(
      decideSample(
        {
          prefixRows: 1,
          mainMatched: true,
          row: { ...row, archived: "yes" },
        },
        sample,
      ),
    ).toBe("attributes-mismatch");
    // Main says published but no visible row: inconsistent, never confirmed.
    expect(decideSample({ prefixRows: 0, mainMatched: true }, sample)).toBe(
      "inconsistent",
    );
  });
});

describe("real baseline capture before launch", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  async function profile() {
    root = await realpath(await mkdtemp(join(tmpdir(), "aw-g3-run-")));
    const home = join(root, ".codex");
    await mkdir(join(home, "skills", ".system"), { recursive: true });
    await writeFile(join(home, "state_5.sqlite"), "SENTINEL-DB");
    await writeFile(join(home, "config.toml"), "SENTINEL-CONFIG");
    await writeFile(join(home, "installation_id"), "SENTINEL-ID");
    return home;
  }

  const vanishing = (name: string): BaselineFs => ({
    lstat: async (path) => {
      if (path.endsWith(`/${name}`)) {
        const error = new Error("gone") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return lstat(path, { bigint: true });
    },
    readdir: (path) => readdir(path),
    realpath: (path) => realpath(path),
  });

  for (const name of [
    "config.toml",
    "installation_id",
    "skills",
    "state_5.sqlite",
  ]) {
    it(`launches nothing when ${name} was listed and then vanished`, async () => {
      const home = await profile();
      const { calls, steps: s } = steps({
        capture: async () => {
          calls.push("capture");
          return captureCodexProfileMetadata(home, vanishing(name));
        },
      });
      const report = await runCodexG3("/private/g3.json", s);
      expect(report).toMatchObject({
        verdict: "NOT RUN",
        reason: "baseline-incomplete",
      });
      expect(calls).not.toContain("launch");
    });
  }

  it("launches nothing without an existing state database", async () => {
    const home = await profile();
    await rm(join(home, "state_5.sqlite"));
    const { calls, steps: s } = steps({
      capture: async () => {
        calls.push("capture");
        return captureCodexProfileMetadata(home);
      },
    });
    expect((await runCodexG3("/private/g3.json", s)).reason).toBe(
      "baseline-incomplete",
    );
    expect(calls).not.toContain("launch");
  });
});
