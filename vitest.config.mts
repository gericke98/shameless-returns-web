import { defineConfig, configDefaults } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";
import { workflow } from "@workflow/vitest";
import { fileURLToPath } from "node:url";

/**
 * Workflow integration tests (`tests/**\/*.integration.test.ts`): the REAL
 * Workflow runtime, in-process, through the official `@workflow/vitest`
 * plugin (node_modules/workflow/docs/testing/index.mdx). They get their own
 * project, as the docs ask: the plugin compiles "use workflow" / "use step",
 * so a workflow imported there is a workflow reference for `start()`, not a
 * function a unit test can call.
 */
const INTEGRATION = "tests/**/*.integration.test.ts";

export default defineConfig({
  plugins: [tsconfigPaths()],
  // Next compiles JSX with the automatic runtime; esbuild defaults to the
  // classic one, which needs React in scope and fails with "React is not
  // defined" the moment a test renders a component.
  esbuild: { jsx: "automatic" },
  // `server-only` throws unless resolved under Next's `react-server`
  // condition, which a plain node test run never sets. Resolve it the way the
  // server bundle does: to the package's own empty module.
  resolve: {
    alias: {
      "server-only": fileURLToPath(new URL("./node_modules/server-only/empty.js", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          // `.tsx` so component tests can live here too. They opt into a DOM with a
          // `// @vitest-environment jsdom` docblock rather than switching the whole
          // suite: everything else is pure logic that runs faster, and more honestly,
          // without one.
          include: ["tests/**/*.test.{ts,tsx}"],
          exclude: [...configDefaults.exclude, INTEGRATION],
          // Many unit files run the real migrations and dozens of real
          // transactions (PGlite, PostgreSQL 16): 1-2 s alone, past the 5 s
          // default when the machine is busy. A test that hangs still fails.
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
      {
        extends: true,
        plugins: [workflow()],
        test: {
          name: "workflow",
          include: [INTEGRATION],
          testTimeout: 60_000,
          // Route the plugin's generated step bundle through Vitest's module
          // runner, so the npm packages the steps import (the Postgres driver,
          // axios) can be replaced by the test (docs: testing § Mocking).
          server: { deps: { inline: [/@workflow\/vitest/] } },
        },
      },
    ],
  },
});
