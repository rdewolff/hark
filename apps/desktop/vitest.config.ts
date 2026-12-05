import { defineConfig } from "vitest/config";

// Pure modules only: no Electron binary needed.
export default defineConfig({ test: { include: ["test/**/*.test.ts"] } });
