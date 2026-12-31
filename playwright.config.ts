import { defineConfig } from "@playwright/test";

const origin = "http://localhost:3198";

export default defineConfig({
  testDir: "./tests/browser",
  testMatch: "**/*.pw.ts",
  workers: 1,
  use: {
    baseURL: origin,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "bun run tests/browser/server.ts",
    url: `${origin}/health`,
    env: { SIMPUL_ORIGIN: origin, SIMPUL_DB: ":memory:" },
  },
});
