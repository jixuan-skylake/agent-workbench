/** Exercise the real Mac acceptance entry in isolated Node processes. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, it } from "vitest";

const entry = fileURLToPath(
  new URL("../ui/catalog-roots.spec.ts", import.meta.url),
);
const execute = promisify(execFile);
let area: string;

beforeEach(async () => {
  area = await mkdtemp(join(tmpdir(), "workbench-catalog-guards-"));
});

afterEach(async () => {
  await rm(area, { recursive: true, force: true });
});

/** Fresh children receive just fixture environment keys. There is no actual
 * provider home, debug log or private sample in the test's input.
 */
function runReal(env: Record<string, string>, importGuard?: string) {
  return execute(
    process.execPath,
    [...(importGuard ? ["--import", importGuard] : []), entry, "--real"],
    { cwd: area, env: { HOME: area, ...env }, timeout: 10_000 },
  );
}

it.each([false, true])(
  "a diagnostic file keeps its existing bytes when the real run is skipped (%j)",
  async (ci) => {
    const log = join(area, "owned-debug.log");
    const sentinel = Buffer.from("disposable-sentinel\0\n");
    await writeFile(log, sentinel, { mode: 0o600 });
    const env: Record<string, string> = { DEBUG_FILE: log };
    if (ci) env.CI = "true";
    const result = await runReal(env);
    expect(result.stdout).toContain("真实验收未执行");
    expect(await readFile(log)).toEqual(sentinel);
  },
);

it.each([
  undefined,
  "CI",
  "DEBUG",
  "PWDEBUG",
  "npm_config_pwdebug",
  "npm_package_config_pwdebug",
])(
  "skips real mode before Playwright or optional fixture config I/O (%s)",
  async (key) => {
    const config = join(area, "fixture.json");
    const guard = join(area, "guard.mjs");
    await writeFile(
      config,
      JSON.stringify({
        sdkClassificationApproved: true,
        projectPath: area,
        expectedUuid: "b2222222-0000-4000-8000-222222222222",
        expectedUpdatedAt: null,
      }),
      { mode: 0o600 },
    );
    await writeFile(
      guard,
      `
      import fs from "node:fs/promises";
      import { registerHooks, syncBuiltinESMExports } from "node:module";
      const open = fs.open;
      fs.open = (path, ...args) => {
        if (path === ${JSON.stringify(config)}) process.exit(86);
        return open(path, ...args);
      };
      syncBuiltinESMExports();
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === "playwright" || specifier.startsWith("playwright/")) {
            throw new Error("Playwright loaded before the entry was eligible.");
          }
          return nextResolve(specifier, context);
        },
      });
      `,
    );
    // An empty value must still close the guard. The config is present only
    // in cases where CI or a diagnostic key should prevent reading it.
    const env: Record<string, string> = {};
    if (key) {
      env[key] = key === "CI" ? "true" : "";
      env.WORKBENCH_CATALOG_REAL_CONFIG = config;
    }
    const result = await runReal(env, guard);
    expect(result.stdout).toContain("真实验收未执行");
  },
);
