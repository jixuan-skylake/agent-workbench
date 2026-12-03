/**
 * G3 orchestration (prepared, never run by the author). The real steps live
 * in codex-catalog.spec.ts; this module fixes their order and the verdict so
 * unit tests can prove both with counters (P3 R1, review I1/I2/I3).
 *
 * Order:
 *   1. read and bind the private sample (strict shared contract). Invalid:
 *      NOT RUN with zero profile metadata, zero evidence and zero launch;
 *   2. create the private evidence directory, capture the before baseline
 *      and write it. Incomplete: NOT RUN, no launch;
 *   3. launch; confirm main built the G3 candidate bound to the same sample
 *      hash and runner-generated launch id (else NOT RUN, nothing observed);
 *      observe; revoke. The synthetic owned-child journal belongs only to G2;
 *      G3 uses its own test app's observed exit and never infers exit from
 *      absence of a journal;
 *   4. always attempt the product Quit and keep its complete outcome (request
 *      delivered, receipt, exit code and signal). If the process was not seen
 *      to exit, the runner's test cleanup runs and its own outcome is kept
 *      too; the after snapshot says whether it followed an observed product
 *      Quit. For a launch that started but never became ready, the launcher
 *      attempts cleanup and the PartialLaunchError carries what it observed;
 *   5. capture and write the after baseline, re-read the sample and require
 *      the same hash, write the report.
 * Each failure is recorded in the trace and lowers the verdict; nothing is
 * turned into a pass. FAIL outranks UNKNOWN, which outranks PASS.
 *
 * Identity (decideSample): a visible row confirms a sample only when its
 * 8-hex label prefix occurs exactly once among all loaded rows (counted
 * before any attribute filter) and the trusted main process confirms the
 * exact full id is published; only then are time, archive and kind compared.
 */
import type {
  BoundCodexG3Spec,
  CodexG3Sample,
} from "../../src/main/codex-g3-sample.ts";
import {
  PartialLaunchError,
  type CleanupOutcome,
  type QuitOutcome,
} from "./codex-app-lifecycle.ts";
import {
  compareCodexProfileMetadata,
  type CodexProfileCapture,
  type CodexProfileComparison,
} from "./codex-g3-baseline.ts";

export interface G3Observation {
  /** Loaded rows (unfiltered) whose label starts with the sample's prefix. */
  prefixRows: number;
  /** Main's exact full-id answer for the current settled publication. */
  mainMatched: boolean;
  /** Attributes of the single prefix row, when there is exactly one. */
  row?: { updatedAt: string | null; archived: string; kind: string };
}

export type SampleDecision =
  | "confirmed"
  | "attributes-mismatch"
  | "ambiguous-prefix"
  | "missing"
  | "not-published"
  | "inconsistent";

export function decideSample(
  observation: G3Observation,
  sample: CodexG3Sample,
): SampleDecision {
  const { prefixRows, mainMatched, row } = observation;
  if (prefixRows > 1) return "ambiguous-prefix";
  if (prefixRows === 0) return mainMatched ? "inconsistent" : "missing";
  if (!mainMatched) return "not-published";
  if (!row) return "inconsistent";
  return row.updatedAt === sample.updatedAt &&
    row.archived === sample.archived &&
    row.kind === sample.kind
    ? "confirmed"
    : "attributes-mismatch";
}

export interface G3Session {
  /** Launch id used in the runner's own startup arguments. */
  launchId: string;
  /** What main actually built, the bound hash, and its claimed launch id. */
  construct(): Promise<{
    kind: string;
    specSha256?: string;
    launchId?: string;
  }>;
  observe(samples: readonly CodexG3Sample[]): Promise<G3Observation[]>;
  /** After revoke: visible rows and how many sample ids main now misses. */
  revoke(samples: readonly CodexG3Sample[]): Promise<{
    rows: number;
    mainMisses: number;
  }>;
  /** Product Quit with its complete outcome (see codex-app-lifecycle). */
  quit(): Promise<QuitOutcome>;
  /** Test cleanup when the process was not seen to exit. */
  cleanup(): Promise<CleanupOutcome | void>;
}

export interface G3Steps {
  readSpec(path: string): Promise<BoundCodexG3Spec | undefined>;
  capture(): Promise<CodexProfileCapture>;
  createEvidence(): Promise<{
    write(name: string, data: unknown): Promise<void>;
  }>;
  launch(bound: BoundCodexG3Spec): Promise<G3Session>;
}

export interface G3Report {
  verdict: "PASS" | "FAIL" | "UNKNOWN" | "NOT RUN";
  reason?: string;
  samples: SampleDecision[];
  revokeCleared: boolean | null;
  /** Complete product Quit outcome, or null if nothing was launched. */
  appQuit: QuitOutcome | null;
  /** Test cleanup outcome when it ran. */
  cleanup: CleanupOutcome | null;
  /** Cleanup outcome of a launch that started but never became ready. */
  partialLaunch: CleanupOutcome | null;
  sampleUnchanged: boolean | null;
  baseline: CodexProfileComparison | null;
  trace: string[];
}

export async function runCodexG3(
  specPath: string,
  steps: G3Steps,
): Promise<G3Report> {
  const report: G3Report = {
    verdict: "NOT RUN",
    samples: [],
    revokeCleared: null,
    appQuit: null,
    cleanup: null,
    partialLaunch: null,
    sampleUnchanged: null,
    baseline: null,
    trace: [],
  };
  const bound = await steps.readSpec(specPath);
  if (!bound) return { ...report, reason: "invalid-sample" };
  const evidence = await steps.createEvidence();
  const before = await steps.capture();
  await evidence.write("before", before);
  if (!before.complete) return { ...report, reason: "baseline-incomplete" };

  let session: G3Session | undefined;
  let mismatch = false;
  try {
    session = await steps.launch(bound);
    report.trace.push("launched");
  } catch (error) {
    if (error instanceof PartialLaunchError) {
      report.trace.push("partial-launch");
      report.partialLaunch = error.cleanup;
    } else report.trace.push("launch-error");
  }
  if (session) {
    try {
      const construct = await session.construct();
      mismatch =
        construct.kind !== "g3-candidate" ||
        construct.specSha256 !== bound.sha256 ||
        construct.launchId !== session.launchId;
    } catch {
      mismatch = true;
    }
    if (mismatch) report.trace.push("construct-mismatch");
    else {
      try {
        const observations = await session.observe(bound.spec.samples);
        report.samples = bound.spec.samples.map((sample, index) =>
          observations[index]
            ? decideSample(observations[index]!, sample)
            : "inconsistent",
        );
        report.trace.push("observed");
        const revoked = await session.revoke(bound.spec.samples);
        report.revokeCleared =
          revoked.rows === 0 &&
          revoked.mainMisses === bound.spec.samples.length;
        report.trace.push("revoked");
      } catch {
        report.trace.push(
          report.trace.includes("observed") ? "revoke-error" : "observe-error",
        );
      }
    }
    try {
      report.appQuit = await session.quit();
    } catch {
      report.trace.push("quit-error");
    }
    if (!report.appQuit?.exited) {
      report.trace.push("cleanup-after-unconfirmed-exit");
      try {
        report.cleanup = (await session.cleanup()) ?? null;
      } catch {
        report.trace.push("cleanup-error");
      }
    }
  }

  const after = await steps.capture();
  await evidence.write("after", {
    ...after,
    takenAfterObservedProductQuit: report.appQuit?.productQuit === true,
    takenAfterObservedExit:
      report.appQuit?.exited === true ||
      report.cleanup?.exitObserved === true ||
      report.partialLaunch?.exitObserved === true,
  });
  report.baseline = compareCodexProfileMetadata(before, after);
  report.sampleUnchanged =
    (await steps.readSpec(specPath))?.sha256 === bound.sha256;

  const definitive =
    report.samples.some((decision) =>
      [
        "attributes-mismatch",
        "missing",
        "not-published",
        "inconsistent",
      ].includes(decision),
    ) ||
    report.revokeCleared === false ||
    report.sampleUnchanged === false ||
    report.baseline.verdict === "FAIL" ||
    // The app exited, but abnormally or without the product Quit receipt.
    report.appQuit?.reason === "abnormal-exit" ||
    report.appQuit?.reason === "bad-receipt";
  const complete =
    !mismatch &&
    report.trace.includes("revoked") &&
    report.samples.length === bound.spec.samples.length &&
    report.samples.every((decision) => decision === "confirmed") &&
    report.appQuit?.productQuit === true &&
    report.baseline.verdict === "PASS";
  report.verdict = mismatch
    ? "NOT RUN"
    : definitive
      ? "FAIL"
      : complete
        ? "PASS"
        : "UNKNOWN";
  if (mismatch) report.reason = "construct-mismatch";
  await evidence.write("report", report);
  return report;
}
