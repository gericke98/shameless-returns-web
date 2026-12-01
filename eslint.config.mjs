// Next's documented flat config (node_modules/next/dist/docs/01-app/03-api-reference/05-config/03-eslint.md):
// "next/core-web-vitals", with every rule at its default severity — including the React Compiler rules that
// eslint-plugin-react-hooks 7 added.
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

export default defineConfig([
  ...nextVitals,
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts", ".swc/**", "app/.well-known/workflow/**"]),
]);
