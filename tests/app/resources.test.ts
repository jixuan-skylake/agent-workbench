/** Verify manifest membership and filesystem containment using isolated artifacts. */
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
    const { allows: resources } = await loadRendererResources(root, manifest);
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

const hash = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

type Publish = (
  stage: string,
  dist: string,
  options?: {
    beforeCommit: (staged: {
      generationRoot: string;
      pendingManifestPath: string;
    }) => Promise<void>;
  },
) => Promise<void>;

const publish = async (): Promise<Publish> => {
  const moduleURL = new URL(
    "../../scripts/renderer-resources.mjs",
    import.meta.url,
  );
  const { publishRendererResources } = (await import(moduleURL.href)) as {
    publishRendererResources: Publish;
  };
  return publishRendererResources;
};

it.each(["legacy v1", "generated v2"])(
  "preserves an adopted %s through failed pointer replacement and a successful retry",
  async (initial) => {
    const publishRendererResources = await publish();
    const area = await mkdtemp(join(tmpdir(), "aw-publish-r2-"));
    try {
      const dist = join(area, "dist");
      const root = join(dist, "renderer");
      const manifest = join(dist, "renderer-manifest.json");
      const first = join(area, "first");
      const second = join(area, "second");
      await mkdir(first);
      await mkdir(second);
      const oldIndex = '<script src="boot.js"></script>';
      const newIndex = '<script src="z.js"></script>';
      await writeFile(join(first, "index.html"), oldIndex);
      await writeFile(join(first, "boot.js"), "old asset");
      await writeFile(join(second, "index.html"), newIndex);
      await writeFile(join(second, "z.js"), "new asset");

      if (initial === "legacy v1") {
        await mkdir(root, { recursive: true });
        await writeFile(join(root, "index.html"), oldIndex);
        await writeFile(join(root, "boot.js"), "old asset");
        await writeFile(
          manifest,
          JSON.stringify({ version: 1, files: ["boot.js", "index.html"] }),
        );
      } else {
        await publishRendererResources(first, dist);
      }

      // R1 wrote into this path and failed after overwriting index.html.
      const unrelated = join(root, "z.js");
      await mkdir(unrelated);
      await writeFile(join(unrelated, "owner.txt"), "untouched");
      const active = JSON.parse(await readFile(manifest, "utf8")) as {
        generation?: string;
      };
      const oldRoot = active.generation ? join(root, active.generation) : root;
      const files = [
        manifest,
        join(oldRoot, "index.html"),
        join(oldRoot, "boot.js"),
        join(unrelated, "owner.txt"),
      ];
      const before = await Promise.all(files.map(hash));
      let failedCandidate: string | undefined;

      await expect(
        publishRendererResources(second, dist, {
          async beforeCommit({ generationRoot, pendingManifestPath }) {
            failedCandidate = generationRoot;
            expect(
              await readFile(join(generationRoot, "index.html"), "utf8"),
            ).toBe(newIndex);
            expect(await readFile(join(generationRoot, "z.js"), "utf8")).toBe(
              "new asset",
            );
            expect(await Promise.all(files.map(hash))).toEqual(before);
            // Make the actual final filesystem rename fail after complete copying.
            await unlink(pendingManifestPath);
          },
        }),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(failedCandidate).toBeDefined();
      await expect(access(failedCandidate!)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await Promise.all(files.map(hash))).toEqual(before);
      const old = await loadRendererResources(root, manifest);
      const oldIndexURL = pathToFileURL(join(oldRoot, "index.html")).href;
      const oldAssetURL = pathToFileURL(join(oldRoot, "boot.js")).href;
      expect(old.entryURL).toBe(oldIndexURL);
      await expect(old.allows(oldIndexURL)).resolves.toBe(true);
      await expect(old.allows(oldAssetURL)).resolves.toBe(true);

      await publishRendererResources(second, dist);
      const next = await loadRendererResources(root, manifest);
      const nextManifest = JSON.parse(await readFile(manifest, "utf8")) as {
        generation: string;
      };
      const nextRoot = join(root, nextManifest.generation);
      expect(nextRoot).not.toBe(oldRoot);
      expect(nextRoot).not.toBe(failedCandidate);
      expect(next.entryURL).toBe(
        pathToFileURL(join(nextRoot, "index.html")).href,
      );
      expect(await readFile(fileURLToPath(next.entryURL), "utf8")).toBe(
        newIndex,
      );
      await expect(
        next.allows(pathToFileURL(join(nextRoot, "z.js")).href),
      ).resolves.toBe(true);
      await expect(next.allows(oldIndexURL)).resolves.toBe(false);
      // An open window keeps the selected manifest and its matching generation.
      await expect(old.allows(oldAssetURL)).resolves.toBe(true);
      expect(await Promise.all(files.slice(1).map(hash))).toEqual(
        before.slice(1),
      );
    } finally {
      await rm(area, { recursive: true, force: true });
    }
  },
);

it("rejects malformed generation pointers, escaping generation directories and missing entry files", async () => {
  const area = await mkdtemp(join(tmpdir(), "aw-manifest-r2-"));
  try {
    const root = join(area, "renderer");
    const manifest = join(area, "renderer-manifest.json");
    await mkdir(root);
    const gen = "generation-12345678-1234-4234-8234-1234567890ab";
    const outer = join(area, "outside");
    await mkdir(outer);
    await writeFile(join(outer, "index.html"), "external entry");
    await symlink(outer, join(root, gen));
    await mkdir(join(root, gen + "\n"));
    await writeFile(
      join(root, gen + "\n", "index.html"),
      "invalid generation entry",
    );
    for (const invalid of [
      { version: 2, generation: "../outside", files: ["index.html"] },
      { version: 2, generation: gen, files: ["index.html"] },
      { version: 2, generation: gen + "\n", files: ["index.html"] },
      {
        version: 2,
        generation: gen,
        files: ["index.html"],
        entry: "other.html",
      },
      { version: 1, files: ["index.html"], generation: gen },
    ]) {
      await writeFile(manifest, JSON.stringify(invalid));
      await expect(loadRendererResources(root, manifest)).rejects.toThrow();
    }
    await unlink(join(root, gen));
    await mkdir(join(root, gen));
    await writeFile(
      manifest,
      JSON.stringify({ version: 2, generation: gen, files: ["index.html"] }),
    );
    await expect(loadRendererResources(root, manifest)).rejects.toThrow(
      "Invalid renderer entry",
    );
  } finally {
    await rm(area, { recursive: true, force: true });
  }
});
