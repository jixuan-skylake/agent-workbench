/** A constrained host may be shorter than the app's native minimum frame. */
import { describe, expect, it } from "vitest";
import { assertNaturalWindowSize } from "../ui/window-size.ts";

const constrainedHost = {
  minimum: [1000, 700],
  workAreaSize: { width: 1024, height: 684 },
};

describe("natural desktop window bounds", () => {
  it("accepts the native minimum frame observed on the short macOS runner", () => {
    expect(() =>
      assertNaturalWindowSize({ ...constrainedHost, actual: [1024, 700] }),
    ).not.toThrow();
  });

  it("rejects both an undersized frame and avoidable work-area overflow", () => {
    expect(() =>
      assertNaturalWindowSize({ ...constrainedHost, actual: [1024, 684] }),
    ).toThrow();
    expect(() =>
      assertNaturalWindowSize({ ...constrainedHost, actual: [1024, 701] }),
    ).toThrow();
    expect(() =>
      assertNaturalWindowSize({ ...constrainedHost, actual: [1025, 700] }),
    ).toThrow();
  });

  it("also respects the preferred dimensions when the work area is bigger", () => {
    const roomyHost = {
      ...constrainedHost,
      workAreaSize: { width: 1800, height: 1200 },
    };
    expect(() =>
      assertNaturalWindowSize({ ...roomyHost, actual: [1440, 960] }),
    ).not.toThrow();
    expect(() =>
      assertNaturalWindowSize({ ...roomyHost, actual: [1441, 960] }),
    ).toThrow();
  });
});
