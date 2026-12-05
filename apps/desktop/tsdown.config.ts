import { defineConfig } from "tsdown";

// Both bundles are complete: the packaged app ships no node_modules. Only Electron itself is
// provided at run time.
const deps = { alwaysBundle: [/.*/], neverBundle: ["electron"], onlyBundle: false as const };

export default defineConfig([
  {
    entry: { main: "src/main.ts" },
    format: "esm",
    platform: "node",
    target: "node24",
    outDir: "dist",
    clean: false,
    dts: false,
    deps,
  },
  {
    // Sandboxed preload scripts must be CommonJS.
    entry: { preload: "src/preload.ts" },
    format: "cjs",
    platform: "node",
    target: "node24",
    outDir: "dist",
    clean: false,
    dts: false,
    outExtensions: () => ({ js: ".cjs" }),
    deps,
  },
]);
