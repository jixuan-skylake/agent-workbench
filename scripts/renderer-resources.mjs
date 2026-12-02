/**
 * Publish a complete generation of regular renderer files before replacing its
 * single manifest pointer. All candidates live on the output volume, and the
 * final rename is the only update observed by a new application instance. Old
 * generations and unrelated files stay available at their existing paths.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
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
import { dirname, join } from "node:path";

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
    if (/[\\:\0]/u.test(entry.name)) {
      throw new Error("Renderer build contains an invalid resource name.");
    }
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

/**
 * The build passes the completed Vite output tree as stage, including
 * index.html and its assets. beforeCommit lets tests inject a filesystem
 * failure after copying and before the manifest switches generations.
 */
export async function publishRendererResources(
  stage,
  dist,
  { beforeCommit } = {},
) {
  if (!(await lstat(stage)).isDirectory())
    throw new Error("Invalid renderer staging directory.");
  const files = (await listAssets(stage)).sort();
  if (!files.includes("index.html"))
    throw new Error("Renderer build is missing index.html.");

  await ensureDirectory(dist);
  const output = join(dist, "renderer");
  await ensureDirectory(output);

  const generation = `generation-${randomUUID()}`;
  const generationRoot = join(output, generation);
  const publishing = await mkdtemp(join(dist, ".renderer-publish-"));
  const pendingManifestPath = join(publishing, "manifest.json");
  let ownsGeneration = false;
  let adopted = false;
  try {
    // Exclusive mkdir makes a generation non-reusable even if a name conflicts.
    await mkdir(generationRoot);
    ownsGeneration = true;
    for (const file of files) {
      const parts = file.split("/");
      const target = join(generationRoot, ...parts);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(stage, ...parts), target, constants.COPYFILE_EXCL);
    }
    await writeFile(
      pendingManifestPath,
      JSON.stringify({ version: 2, generation, files }) + "\n",
    );
    await beforeCommit?.({ generationRoot, pendingManifestPath });
    await rename(pendingManifestPath, join(dist, "renderer-manifest.json"));
    adopted = true;
  } finally {
    // Scratch cleanup must not mask an earlier write failure or report a
    // successful adoption as failed. Restrict deletion to this invocation.
    const owned =
      ownsGeneration && !adopted ? [publishing, generationRoot] : [publishing];
    await Promise.allSettled(
      owned.map((path) => rm(path, { recursive: true, force: true })),
    );
  }
}
