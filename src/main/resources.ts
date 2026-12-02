/**
 * Select the entry URL and file allowlist from a single manifest read. A running
 * process stays bound to that generation even if a later build adopts a new
 * one. Chromium requests must resolve to listed regular files in that same
 * tree. The legacy manifest can serve the intact pre-generation build during
 * the transition to the first successful generation publish.
 */
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const entryName = "index.html";
const generationName =
  /^generation-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;

function validResource(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !/[\\:\0]/u.test(value) &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function readManifest(value: unknown): {
  files: Set<string>;
  generation?: string;
} {
  if (
    !value ||
    typeof value !== "object" ||
    !("version" in value) ||
    !("files" in value) ||
    !Array.isArray(value.files) ||
    !value.files.every(validResource)
  ) {
    throw new Error("Invalid renderer resource manifest.");
  }
  const files = new Set<string>(value.files);
  if (files.size !== value.files.length || !files.has(entryName)) {
    throw new Error("Invalid renderer resource set.");
  }
  const keyCount = Object.keys(value).length;
  if (value.version === 1 && keyCount === 2) return { files };
  if (
    value.version === 2 &&
    keyCount === 3 &&
    "generation" in value &&
    typeof value.generation === "string" &&
    generationName.test(value.generation)
  ) {
    return { files, generation: value.generation };
  }
  throw new Error("Invalid renderer resource generation.");
}

export interface RendererResources {
  entryURL: string;
  allows(requestURL: string): Promise<boolean>;
}

export async function loadRendererResources(
  root: string,
  manifestPath: string,
): Promise<RendererResources> {
  if (
    !(await lstat(root)).isDirectory() ||
    !(await lstat(manifestPath)).isFile()
  ) {
    throw new Error("Invalid renderer publication.");
  }
  const { files, generation } = readManifest(
    JSON.parse(await readFile(manifestPath, "utf8")),
  );
  const canonicalRoot = await realpath(root);
  const assets = generation === undefined ? root : join(root, generation);
  const canonicalAssets =
    generation === undefined ? canonicalRoot : join(canonicalRoot, generation);
  if (
    generation !== undefined &&
    (!(await lstat(assets)).isDirectory() ||
      (await realpath(assets)) !== canonicalAssets)
  ) {
    throw new Error("Invalid renderer generation directory.");
  }

  async function allows(requestURL: string): Promise<boolean> {
    try {
      const requestedFile = fileURLToPath(requestURL);
      const asset = relative(assets, requestedFile);
      if (isAbsolute(asset) || !files.has(asset.split(sep).join("/")))
        return false;
      const canonicalFile = await realpath(requestedFile);
      // Even an approved filename cannot redirect to a different file within
      // the same generation or into another, unlisted generation.
      return (
        canonicalFile === join(canonicalAssets, asset) &&
        (await lstat(requestedFile)).isFile()
      );
    } catch {
      return false;
    }
  }

  const entryURL = pathToFileURL(join(assets, entryName)).href;
  if (!(await allows(entryURL))) throw new Error("Invalid renderer entry.");
  return { entryURL, allows };
}
