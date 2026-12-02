/** Verify manifest membership and filesystem containment using isolated artifacts. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { loadRendererResources } from "../../src/main/resources.js";

it("accepts current regular renderer assets and refuses history, aliases and escaping links", async () => {
  const area = await mkdtemp(join(tmpdir(), "aw-resource-test-"));
  try {
    const root = join(area, "renderer");
    const manifest = join(area, "renderer-manifest.json");
    await mkdir(join(root, "assets"), { recursive: true });
    const url = (name: string) => pathToFileURL(join(root, name)).href;
    await writeFile(join(root, "index.html"), "local UI");
    await writeFile(join(root, "assets/app.js"), "current UI asset");
    await writeFile(join(root, "historical.js"), "retired UI");
    await writeFile(join(area, "outside.js"), "synthetic outside asset");
    await symlink(join(area, "outside.js"), join(root, "escape.js"));
    await symlink(join(root, "historical.js"), join(root, "alias.js"));
    await writeFile(
      manifest,
      JSON.stringify({
        version: 1,
        files: [
          "index.html",
          "assets/app.js",
          "escape.js",
          "alias.js",
          "assets",
        ],
      }),
    );
    const resources = await loadRendererResources(root, manifest);
    await expect(resources(url("index.html"))).resolves.toBe(true);
    await expect(resources(url("assets/app.js"))).resolves.toBe(true);
    for (const name of [
      "historical.js",
      "escape.js",
      "alias.js",
      "assets",
      "../outside.js",
      "../renderer-manifest.json",
    ]) {
      await expect(resources(url(name))).resolves.toBe(false);
    }
    await expect(resources("https://example.invalid/index.html")).resolves.toBe(
      false,
    );
    await writeFile(
      manifest,
      JSON.stringify({ version: 1, files: ["index.html", "../outside.js"] }),
    );
    await expect(loadRendererResources(root, manifest)).rejects.toThrow();
  } finally {
    await rm(area, { recursive: true, force: true });
  }
});
