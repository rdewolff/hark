// Ships the built web app inside the gateway package, where `hark serve` serves it from.
import { cpSync, existsSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

const from = fileURLToPath(new URL("../../web/dist", import.meta.url));
const to = fileURLToPath(new URL("../dist/web", import.meta.url));
if (!existsSync(from)) {
  console.error("apps/web/dist is missing. Run `pnpm --filter @hark/web build` first.");
  process.exit(1);
}
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
console.log("Copied web app to dist/web");
