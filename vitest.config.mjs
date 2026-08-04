import { defineConfig } from "vitest/config";

// Pinna TZ så att fmtDateTime-tester (lokala getters) är deterministiska
// både lokalt (Europe/Stockholm) och i CI (UTC). Sätts innan workers spawnas.
process.env.TZ = "UTC";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["tests/**/*.test.js"],
    coverage: {
      provider: "v8",
      include: ["main.js"],
      reporter: ["text", "lcov"],
      // Acceptanskriterium #1904: main.js >= 90% statement coverage.
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 90,
        lines: 90,
      },
    },
  },
});
