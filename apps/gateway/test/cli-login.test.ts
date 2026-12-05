import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { CredentialStore } from "../src/state.ts";
import { type FakeT3, fakeT3Home, startFakeT3 } from "./fakes.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
let t3: FakeT3;

beforeEach(async () => {
  t3 = await startFakeT3();
});
afterEach(async () => {
  await t3.close();
});

function runCli(env: NodeJS.ProcessEnv, args: string[]) {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", cli, ...args],
      { env: { PATH: process.env.PATH, HARK_LOG: "silent", ...env }, stdio: "pipe" },
    );
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.stdin.end();
    child.on("close", (code) => resolve({ code, output }));
  });
}

describe.runIf(process.platform !== "win32")("hark login on the T3 Code computer", () => {
  it("finds the running T3 Code and its t3 command, and needs no code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hark-cli-login-"));
    const t3Home = fakeT3Home(dir, { origin: t3.origin });
    const stub = join(dir, "t3");
    writeFileSync(
      stub,
      `#!/bin/sh\necho "$@" >> "${dir}/calls"\necho '{"id":"c1","credential":"STUBCODE1234"}'\n`,
    );
    chmodSync(stub, 0o755);
    t3.signIn.codes.add("STUBCODE1234");
    const harkHome = join(dir, "hark");
    const env = {
      HOME: dir,
      HARK_HOME: harkHome,
      T3CODE_HOME: t3Home,
      T3CODE_CLI_PATH: stub,
      OPENAI_API_KEY: "sk-env",
    };
    const result = await runCli(env, ["login", "--access", "full-access"]);
    expect(result.output).toContain(`Connecting Hark to T3 Code at ${t3.origin}.`);
    expect(result.output).toContain(
      "T3 Code runs on this computer, so no browser or code is needed.",
    );
    expect(result.output).toContain("Connected with Full access.");
    expect(result.code).toBe(0);
    expect(t3.signIn.approvals).toEqual([{ code: "STUBCODE1234", access: "full-access" }]);
    expect(new CredentialStore(harkHome).read().t3).toMatchObject({
      origin: t3.origin,
      access: "full-access",
    });

    // A second login replaces the first and revokes it at T3 Code.
    t3.signIn.codes.add("STUBCODE1234");
    await runCli(env, ["login", "--access", "auto"]);
    expect(t3.signIn.revoked).toEqual(["t3-issued-1"]);
  });
});
