/** Exercise read-only identity changes without signalling any process. */
import { describe, expect, it } from "vitest";
import { hasExited } from "../ui/recovery.spec.ts";

const processIdentity = {
  pid: 4250,
  parent: 4249,
  started: "Wed Dec  2 14:45:20 2026",
  command: "/synthetic/Electron Helper --type=utility",
  state: "S",
};

describe("recovery test exit monitor", () => {
  it("keeps waiting for the same birth after reparenting or an argv change", () => {
    expect(
      hasExited(processIdentity, () => ({ ...processIdentity, parent: 1 })),
    ).toBe(false);
    expect(
      hasExited(processIdentity, () => ({
        ...processIdentity,
        command: "new title",
      })),
    ).toBe(false);
  });

  it("accepts an absent PID or a provably different birth", () => {
    expect(hasExited(processIdentity, () => undefined)).toBe(true);
    expect(
      hasExited(processIdentity, () => ({
        ...processIdentity,
        started: "Wed Dec  2 14:45:21 2026",
      })),
    ).toBe(true);
  });

  it("fails closed when the process identity cannot be observed", () => {
    expect(() =>
      hasExited(processIdentity, () => {
        throw new Error("observation failed");
      }),
    ).toThrow("observation failed");
    expect(() =>
      hasExited(processIdentity, () => ({ ...processIdentity, started: "" })),
    ).toThrow("birth");
  });
});
