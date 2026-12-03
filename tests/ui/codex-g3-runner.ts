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
 *      hash (else NOT RUN, nothing observed); observe; revoke;
 *   4. always attempt the product Quit; if its exit was not observed the
 *      runner's cleanup runs and the after snapshot is labelled as taken
 *      without an observed app exit;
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
  /** What main actually built (main-only marker), and the bound hash. */
  construct(): Promise<{ kind: string; specSha256?: string }>;
  observe(samples: readonly CodexG3Sample[]): Promise<G3Observation[]>;
  /** After revoke: visible rows and how many sample ids main now misses. */
  revoke(samples: readonly CodexG3Sample[]): Promise<{
    rows: number;
    mainMisses: number;
  }>;
  /** Product Quit; exitObserved only from the runner's own child exit. */
  quit(): Promise<{ exitObserved: boolean }>;
  /** Test cleanup when the product Quit was not observed to finish. */
  cleanup(): Promise<void>;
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
  appExitObserved: boolean | null;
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
    appExitObserved: null,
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
  } catch {
    report.trace.push("launch-error");
  }
  if (session) {
    try {
      const construct = await session.construct();
      mismatch =
        construct.kind !== "g3-candidate" ||
        construct.specSha256 !== bound.sha256;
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
      report.appExitObserved = (await session.quit()).exitObserved;
    } catch {
      report.appExitObserved = false;
      report.trace.push("quit-error");
    }
    if (!report.appExitObserved) {
      report.trace.push("cleanup-after-unconfirmed-exit");
      try {
        await session.cleanup();
      } catch {
        report.trace.push("cleanup-error");
      }
    }
  }

  const after = await steps.capture();
  await evidence.write("after", {
    ...after,
    takenAfterObservedAppExit: report.appExitObserved === true,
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
    report.baseline.verdict === "FAIL";
  const complete =
    !mismatch &&
    report.trace.includes("revoked") &&
    report.samples.length === bound.spec.samples.length &&
    report.samples.every((decision) => decision === "confirmed") &&
    report.appExitObserved === true &&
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
