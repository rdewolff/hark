// Copies the built web app into dist/web, which the app serves from its asar.
import { cpSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(new URL("../../web/dist", import.meta.url));
const to = fileURLToPath(new URL("../dist/web", import.meta.url));
if (!existsSync(`${from}/index.html`)) {
  console.error("apps/web/dist is missing. Run `pnpm build` first.");
  process.exit(1);
}
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
console.log("Copied web app to dist/web");
