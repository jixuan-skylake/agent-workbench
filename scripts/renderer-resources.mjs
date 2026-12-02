/**
 * Publish only the regular files made in the current renderer staging tree.
 * The runtime reads a sibling manifest. Existing unrelated files inside dist
 * stay on disk and never enter the manifest. Each known file is replaced by
 * rename, so a stale destination symlink is not followed by a copy.
 */
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

async function ensureDirectory(path) {
  try {
    await mkdir(path);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  if (!(await lstat(path)).isDirectory()) {
    throw new Error("Renderer output directory must not be a symlink.");
  }
}

async function listAssets(root, parts = []) {
  const files = [];
  for (const entry of await readdir(join(root, ...parts), {
    withFileTypes: true,
  })) {
    const next = [...parts, entry.name];
    if (entry.isDirectory()) files.push(...(await listAssets(root, next)));
    else if (entry.isFile()) files.push(next.join("/"));
    else
      throw new Error(
        "Renderer build must contain only directories and regular files.",
      );
  }
  return files;
}

export async function publishRendererResources(stage, dist) {
  if (!(await lstat(stage)).isDirectory())
    throw new Error("Invalid renderer staging directory.");
  const files = (await listAssets(stage)).sort();
  if (!files.includes("index.html"))
    throw new Error("Renderer build is missing index.html.");

  await ensureDirectory(dist);
  const output = join(dist, "renderer");
  await ensureDirectory(output);
  const publishing = await mkdtemp(join(dist, ".renderer-publish-"));
  const temporary = join(publishing, "next");
  try {
    for (const file of files) {
      const parts = file.split("/");
      const name = parts.pop();
      let parent = output;
      for (const part of parts) {
        parent = join(parent, part);
        await ensureDirectory(parent);
      }
      await copyFile(join(stage, ...parts, name), temporary);
      await rename(temporary, join(parent, name));
    }
    await writeFile(temporary, JSON.stringify({ version: 1, files }) + "\n");
    await rename(temporary, join(dist, "renderer-manifest.json"));
  } finally {
    await rm(publishing, { recursive: true, force: true });
  }
}
