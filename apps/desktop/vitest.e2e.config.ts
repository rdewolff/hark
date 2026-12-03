import { defineConfig } from "vitest/config";

// The app driven by Playwright (§15 of the desktop spec). Needs the Electron binary and a build.
export default defineConfig({
  test: {
    include: ["e2e/**/*.test.ts"],
    testTimeout: 90_000,
    hookTimeout: 90_000,
    fileParallelism: false,
  },
});
