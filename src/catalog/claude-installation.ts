/** Locate the exact SDK entry in this app's trusted npm installation. Both
 * dist/main and dist/catalog are two levels below the app root. There is no
 * Node ancestor-package lookup, vendor import, CLI launch or user profile I/O.
 * npm verifies registry integrity at install; this runtime guard checks the
 * installed name/version and confined entry, not a host-wide integrity attestation.
 */
import { access, readFile, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function locateClaudeSdk(
  resources: string,
): Promise<string | null> {
  try {
    const modules = await realpath(join(resources, "../../node_modules"));
    const dir = join(modules, "@anthropic-ai", "claude-agent-sdk");
    const manifest = join(dir, "package.json");
    const entry = join(dir, "sdk.mjs");
    // Resolve both paths before reading metadata. Escaping package, manifest
    // or entry links cannot substitute an unrelated ancestor's installation.
    const [manifestPath, entryPath] = await Promise.all([
      realpath(manifest),
      realpath(entry),
    ]);
    if (manifestPath !== manifest || entryPath !== entry) return null;
    const pkg: unknown = JSON.parse(await readFile(manifest, "utf8"));
    if (
      !pkg ||
      typeof pkg !== "object" ||
      !("name" in pkg) ||
      pkg.name !== "@anthropic-ai/claude-agent-sdk" ||
      !("version" in pkg) ||
      pkg.version !== "0.3.334" ||
      !(await stat(entry)).isFile()
    )
      return null;
    await access(entry, constants.R_OK);
    return pathToFileURL(entry).href;
  } catch {
    return null;
  }
}
