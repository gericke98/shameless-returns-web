// Next's documented flat config (node_modules/next/dist/docs/01-app/03-api-reference/05-config/03-eslint.md),
// same blocking rule set as the old .eslintrc.json ("next/core-web-vitals" on Next 14).
import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";

// eslint-plugin-react-hooks 7 (with eslint-config-next 16) adds the React Compiler rules. They flag real
// patterns in existing UI (setState in effects in the portal wizard, JSX in try/catch); fixing those
// changes component behaviour, which F3 (a framework upgrade with no logic change) does not do. They
// report as warnings — visible in CI, not blocking — until adopting them is decided on its own
// (docs/superpowers/plans/2026-12-01-f3-next16-plan.md, "Follow-ups").
const REACT_COMPILER_RULES = [
  "static-components", "use-memo", "preserve-manual-memoization", "incompatible-library", "immutability",
  "globals", "refs", "set-state-in-effect", "error-boundaries", "purity", "set-state-in-render",
  "unsupported-syntax", "config", "gating",
];

export default defineConfig([
  ...nextVitals,
  { rules: Object.fromEntries(REACT_COMPILER_RULES.map((r) => [`react-hooks/${r}`, "warn"])) },
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts", ".swc/**", "app/.well-known/workflow/**"]),
]);
