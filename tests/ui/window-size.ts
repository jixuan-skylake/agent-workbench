/** Bounds checks for the unzoomed, native Electron startup frame. */
import assert from "node:assert/strict";

interface NaturalWindowSize {
  actual: number[];
  minimum: number[];
  workAreaSize: { width: number; height: number };
}

export function assertNaturalWindowSize({
  actual,
  minimum,
  workAreaSize,
}: NaturalWindowSize) {
  assert.deepEqual(minimum, [1000, 700], "native window minimum");
  const axes = [
    ["width", actual[0], minimum[0], 1440, workAreaSize.width],
    ["height", actual[1], minimum[1], 960, workAreaSize.height],
  ] as const;
  for (const [axis, measured, floor, preferred, available] of axes) {
    // macOS places the initial window. Require its configured minimum and
    // cap the acceptable frame at the available work area or preferred size.
    // If the work area is smaller than the minimum, only the minimum fits
    // these bounds, matching the overflow needed by the native constraint.
    const ceiling = Math.max(floor, Math.min(preferred, available));
    assert.ok(
      measured >= floor && measured <= ceiling,
      `native ${axis}: ${measured} outside ${floor}…${ceiling} (work area ${available})`,
    );
  }
}
