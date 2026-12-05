// Runs `Hark --self-test` and reports its result. With no argument it runs the unpackaged app
// with the Electron binary; with a path it runs that executable (a packaged app).
// The result is read from a file, because a packaged Windows app may have no usable stdout.
// --as-node: also sets ELECTRON_RUN_AS_NODE=1 and passes a script with -e; the run-as-node fuse
// must make the app ignore both, so the script must not run and the self-test must pass.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const asNode = process.argv.includes("--as-node");
const executable = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
const out = join(mkdtempSync(join(tmpdir(), "hark-self-test-out-")), "result.json");
const [file, args] = executable
  ? [executable, []]
  : [
      createRequire(import.meta.url)("electron"),
      [resolve(fileURLToPath(new URL("..", import.meta.url)))],
    ];

const env = { ...process.env };
// Never the real setup: the self-test makes its own temporary home.
for (const name of ["HARK_HOME", "T3CODE_HOME", "OPENAI_API_KEY", "ELECTRON_RUN_AS_NODE"])
  delete env[name];
if (asNode) env.ELECTRON_RUN_AS_NODE = "1";
const nodeScript = asNode ? ["-e", "process.stdout.write('RAN-AS-NODE')"] : [];

let stdout = "";
const child = spawn(file, [...args, ...nodeScript, "--self-test", `--self-test-out=${out}`], {
  env,
  stdio: ["ignore", "pipe", "inherit"],
});
child.stdout.on("data", (chunk) => (stdout += chunk));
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
    if (stdout.includes("RAN-AS-NODE"))
      console.error("ELECTRON_RUN_AS_NODE=1 turned the app into Node: the runAsNode fuse is on.");
    process.exit(1);
  }
  console.log(JSON.stringify(result, null, 2));
  if (asNode && stdout.includes("RAN-AS-NODE")) {
    console.error("ELECTRON_RUN_AS_NODE=1 turned the app into Node: the runAsNode fuse is on.");
    process.exit(1);
  }
  if (asNode) console.log("ELECTRON_RUN_AS_NODE=1 was ignored: the app ran as itself.");
  process.exit(result.ok && code === 0 ? 0 : 1);
});
