import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const gateway = process.env.HARK_GATEWAY ?? "http://127.0.0.1:3774";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // @hark/core's hooks must use the app's React.
  resolve: { dedupe: ["react", "react-dom"] },
  build: { outDir: "dist", assetsDir: "assets", sourcemap: false, target: "es2022" },
  server: {
    proxy: {
      // The gateway refuses cross-origin requests; the dev server is a different origin, so drop it.
      "/v1": {
        target: gateway,
        configure: (proxy) => proxy.on("proxyReq", (request) => request.removeHeader("origin")),
      },
    },
  },
});
