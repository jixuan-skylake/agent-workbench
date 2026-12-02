/**
 * Compile only the static renderer. The desktop build supplies a fresh private
 * output directory and the existing publisher switches the resource manifest.
 */
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL("./src/renderer/", import.meta.url)),
  base: "./",
  publicDir: false,
  envDir: false,
  build: { target: "es2024", modulePreload: false },
});
