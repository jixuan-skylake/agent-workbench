/**
 * Build isolated desktop entry points and a separate Electron SQLite binding.
 * Installed dependencies come from package-lock.json. A private staging tree
 * excludes the Node prebuild and generated objects so the source build cannot
 * reuse or mutate the Node binary used by Vitest.
 */
import { createHash } from "node:crypto";
import {
  cp,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL, fileURLToPath } from "node:url";
import { rebuild } from "@electron/rebuild";
import { build } from "esbuild";
import { extract } from "tar";
import { build as buildRenderer } from "vite";
import { publishRendererResources } from "./renderer-resources.mjs";

/* global fetch, AbortSignal */

const root = fileURLToPath(new URL("../", import.meta.url));
const require = createRequire(import.meta.url);
const installed = (packageName) =>
  dirname(require.resolve(`${packageName}/package.json`));
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const lock = JSON.parse(
  await readFile(join(root, "package-lock.json"), "utf8"),
);
const electronManifest = JSON.parse(
  await readFile(join(installed("electron"), "package.json"), "utf8"),
);
// Node resolves the SDK's ESM entry without loading it. Only the isolated
// utility may import it. Its path-length scope rule depends on this version.
const claudeSdkName = "@anthropic-ai/claude-agent-sdk";
const claudeManifest = JSON.parse(
  await readFile(
    join(dirname(require.resolve(claudeSdkName)), "package.json"),
    "utf8",
  ),
);
if (
  claudeManifest.version !== "0.3.334" ||
  manifest.dependencies[claudeSdkName] !== claudeManifest.version ||
  lock.packages[`node_modules/${claudeSdkName}`].version !==
    claudeManifest.version
)
  throw new Error(
    "Installed Claude SDK differs from the verified catalog release.",
  );
const sqliteSource = installed("better-sqlite3");
const sqliteManifest = JSON.parse(
  await readFile(join(sqliteSource, "package.json"), "utf8"),
);

if (
  electronManifest.version !== manifest.devDependencies.electron ||
  electronManifest.version !== lock.packages["node_modules/electron"].version ||
  sqliteManifest.version !== manifest.dependencies["better-sqlite3"] ||
  sqliteManifest.version !==
    lock.packages["node_modules/better-sqlite3"].version
) {
  throw new Error(
    "Installed Electron/SQLite versions differ from the locked build inputs.",
  );
}

const nativeArea = join(root, ".local", "electron-native");
await mkdir(nativeArea, { recursive: true, mode: 0o700 });
const staging = await mkdtemp(join(nativeArea, "build-"));
const stagedModules = join(staging, "node_modules");
const stagedSqlite = join(stagedModules, "better-sqlite3");
const dist = join(root, "dist");
const electronHeaders = {
  version: "45.5.0",
  url: "https://artifacts.electronjs.org/headers/dist/v45.5.0/node-v45.5.0-headers.tar.gz",
  sha256: "6b1293280e4edd9a106ca34e22ffeb1c5cadeee5b474c5ac8b180fbf20eac81d",
};

/**
 * node-gyp 12's downloader pipes into the pre-v8 tar streaming API. Supply
 * independently pinned official Electron headers using node-gyp's documented
 * nodedir input so the build can use the patched tar release and a private tree.
 */
async function rebuildWithVerifiedHeaders() {
  if (electronManifest.version !== electronHeaders.version) {
    throw new Error(
      "Electron header checksum must be pinned for the installed version.",
    );
  }
  const response = await fetch(electronHeaders.url, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok)
    throw new Error(`Electron header download failed: ${response.status}`);
  const archive = new Uint8Array(await response.arrayBuffer());
  if (
    createHash("sha256").update(archive).digest("hex") !==
    electronHeaders.sha256
  ) {
    throw new Error("Official Electron header checksum mismatch.");
  }
  const headers = join(staging, "electron-headers");
  await mkdir(headers);
  await extract({ input: archive, strip: 1, cwd: headers, strict: true });
  const key = "npm_package_config_node_gyp_nodedir";
  const previous = process.env[key];
  process.env[key] = headers;
  try {
    await rebuild({
      buildPath: staging,
      electronVersion: electronManifest.version,
      arch: process.arch,
      force: true,
      onlyModules: ["better-sqlite3"],
      buildFromSource: true,
    });
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
}

try {
  await mkdir(stagedSqlite, { recursive: true });
  const buildInputs = ["package.json", "binding.gyp", "src", "lib", "deps"];
  for (const name of buildInputs) {
    await cp(join(sqliteSource, name), join(stagedSqlite, name), {
      recursive: true,
    });
  }
  // binding.gyp resolves the installed header package by name inside its own
  // build tree. Keep both inputs independent of paths in the source install.
  const sqliteRequire = createRequire(join(sqliteSource, "package.json"));
  const headers = dirname(sqliteRequire.resolve("node-addon-api/package.json"));
  await cp(headers, join(stagedModules, "node-addon-api"), { recursive: true });
  await writeFile(
    join(staging, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: { "better-sqlite3": sqliteManifest.version },
    }),
  );
  await rebuildWithVerifiedHeaders();

  const nativeOutput = join(dist, "native", "electron");
  const rendererStage = join(staging, "renderer");
  await mkdir(nativeOutput, { recursive: true });
  await mkdir(rendererStage);
  await copyFile(
    join(stagedSqlite, "build", "Release", "better_sqlite3.node"),
    join(nativeOutput, "better_sqlite3.node"),
  );
  await build({
    absWorkingDir: root,
    entryPoints: {
      "main/main": "src/main/main.ts",
      "preload/preload": "src/preload/preload.ts",
      "catalog/claude-worker": "src/catalog/claude-worker.ts",
      "coordinator/worker": "src/coordinator/worker.ts",
    },
    bundle: true,
    format: "cjs",
    outExtension: { ".js": ".cjs" },
    outdir: dist,
    platform: "node",
    target: "node24",
    // The worker loads the npm wrapper and selects its separate native
    // binding by absolute path. The other two entry points import neither.
    external: ["electron", "better-sqlite3", claudeSdkName],
    logLevel: "info",
  });
  await buildRenderer({
    configFile: join(root, "vite.config.ts"),
    build: { outDir: rendererStage, emptyOutDir: false },
  });
  // Retain each installed MIT notice beside the compiled renderer for
  // redistribution, including React DOM's bundled scheduler.
  const notices = join(rendererStage, "licenses");
  await mkdir(notices);
  for (const dependency of ["react", "react-dom", "scheduler"]) {
    await copyFile(
      join(installed(dependency), "LICENSE"),
      join(notices, `${dependency}.txt`),
    );
  }
  await publishRendererResources(rendererStage, dist);
} finally {
  await rm(staging, { recursive: true, force: true });
}
