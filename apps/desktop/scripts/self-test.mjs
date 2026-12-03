// Runs `Hark --self-test` and reports its result. With no argument it runs the unpackaged app
// with the Electron binary; with a path it runs that executable (a packaged app).
// The result is read from a file, because a packaged Windows app may have no usable stdout.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const executable = process.argv[2];
const out = join(mkdtempSync(join(tmpdir(), "hark-self-test-out-")), "result.json");
const [file, args] = executable
  ? [executable, []]
  : [createRequire(import.meta.url)("electron"), [fileURLToPath(new URL("..", import.meta.url))]];

const env = { ...process.env };
// Never the real setup: the self-test makes its own temporary home.
for (const name of ["HARK_HOME", "T3CODE_HOME", "OPENAI_API_KEY", "ELECTRON_RUN_AS_NODE"])
  delete env[name];

const child = spawn(file, [...args, "--self-test", `--self-test-out=${out}`], {
  env,
  stdio: ["ignore", "ignore", "inherit"],
});
const timer = setTimeout(() => {
  console.error("The self-test did not finish in 3 minutes.");
  child.kill();
  process.exit(1);
}, 180_000);
child.on("exit", (code) => {
  clearTimeout(timer);
  let result;
  try {
    result = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    console.error(`The self-test wrote no result (exit code ${code}).`);
    process.exit(1);
  }
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok && code === 0 ? 0 : 1);
});
