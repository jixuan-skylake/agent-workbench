/** Run foundation integration tests in Node so they use the real SQLite binding. */
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { environment: "node", include: ["tests/app/**/*.test.ts"] },
});
