/** Keep the domain and integration tests on ESLint's TypeScript-aware rules. */
import javascript from "@eslint/js";
import tseslint from "typescript-eslint";

export default [
  { ignores: ["dist/**", "build/**", ".local/**", ".superpowers/**"] },
  javascript.configs.recommended,
  ...tseslint.configs.recommended,
];
