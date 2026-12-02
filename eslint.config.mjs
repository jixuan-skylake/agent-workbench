/** Keep the domain and integration tests on ESLint's TypeScript-aware rules. */
import javascript from "@eslint/js";
import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/**", "build/**", ".local/**", ".superpowers/**"] },
  javascript.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/renderer/**/*.{ts,tsx}", "tests/ui/**/*.ts"],
    languageOptions: {
      globals: {
        window: "readonly",
        document: "readonly",
        localStorage: "readonly",
        crypto: "readonly",
        TextEncoder: "readonly",
        HTMLElement: "readonly",
      },
    },
  },
];
