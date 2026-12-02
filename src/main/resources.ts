/**
 * Runtime allowlist for local renderer files. Build publication records the
 * precise resource set separately from the asset tree. Each Chromium file
 * request must match a listed regular file under the canonical renderer root;
 * unused files and links to any other path are denied even if left on disk.
 */
import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

function validResource(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !/[\\\0]/u.test(value) &&
    value
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

export async function loadRendererResources(
  root: string,
  manifestPath: string,
): Promise<(requestURL: string) => Promise<boolean>> {
  if (!(await lstat(root)).isDirectory())
    throw new Error("Invalid renderer root.");
  const canonicalRoot = await realpath(root);
  const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  if (
    !manifest ||
    typeof manifest !== "object" ||
    !("version" in manifest) ||
    manifest.version !== 1 ||
    !("files" in manifest) ||
    !Array.isArray(manifest.files) ||
    !manifest.files.every(validResource)
  ) {
    throw new Error("Invalid renderer resource manifest.");
  }
  const files = new Set<string>(manifest.files);
  if (files.size !== manifest.files.length || !files.has("index.html")) {
    throw new Error("Invalid renderer resource set.");
  }

  return async (requestURL) => {
    try {
      const requestedFile = fileURLToPath(requestURL);
      const asset = relative(root, requestedFile);
      if (isAbsolute(asset) || !files.has(asset.split(sep).join("/")))
        return false;
      const canonicalFile = await realpath(requestedFile);
      // An authorized filename cannot alias a different file, even when the
      // target remains in the renderer tree and would pass a prefix check.
      return (
        canonicalFile === join(canonicalRoot, asset) &&
        (await lstat(requestedFile)).isFile()
      );
    } catch {
      return false;
    }
  };
}
