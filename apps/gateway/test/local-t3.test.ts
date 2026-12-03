import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createLocalSignInCode, localT3Cli } from "../src/local-t3.ts";

/** A T3 home with a running-server file and a fake `t3` that logs its arguments. */
function t3Home(options: { origin?: string; script?: string; cli?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "hark-t3-"));
  mkdirSync(join(home, "userdata"));
  mkdirSync(join(home, "bin"));
  if (options.origin !== undefined) {
    writeFileSync(
      join(home, "userdata", "server-runtime.json"),
      JSON.stringify({ origin: options.origin }),
    );
  }
  const cli = join(home, "bin", "t3");
  const log = join(home, "calls.log");
  if (options.cli !== false) {
    writeFileSync(
      cli,
      `#!/bin/sh\necho "$@" >> "${log}"\n${
        options.script ??
        `if [ "$3" = create ]; then echo '{"id":"cred-1","credential":"SECRET123456","scopes":[]}'; fi`
      }\n`,
    );
    chmodSync(cli, 0o755);
  }
  const env = { PATH: process.env.PATH, T3CODE_HOME: home } as NodeJS.ProcessEnv;
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  return { home, cli, env, calls };
}

describe("localT3Cli", () => {
  it("finds the t3 command when the origin is the T3 Code server on this computer", () => {
    const { cli, env } = t3Home({ origin: "http://127.0.0.1:3773" });
    expect(localT3Cli("http://127.0.0.1:3773", env)).toBe(cli);
    expect(localT3Cli("http://localhost:3773/", env)).toBe(cli);
  });

  it("returns null for another server, no running server, or no t3 command", () => {
    expect(
      localT3Cli("http://127.0.0.1:4000", t3Home({ origin: "http://127.0.0.1:3773" }).env),
    ).toBeNull();
    expect(localT3Cli("http://127.0.0.1:3773", t3Home().env)).toBeNull();
    expect(
      localT3Cli(
        "http://127.0.0.1:3773",
        t3Home({ origin: "http://127.0.0.1:3773", cli: false }).env,
      ),
    ).toBeNull();
  });

  it("prefers T3CODE_CLI_PATH", () => {
    const { env } = t3Home({ origin: "http://127.0.0.1:3773" });
    const other = t3Home();
    expect(localT3Cli("http://127.0.0.1:3773", { ...env, T3CODE_CLI_PATH: other.cli })).toBe(
      other.cli,
    );
  });
});

describe("createLocalSignInCode", () => {
  it("issues a short-lived single-use code and can revoke it", async () => {
    const { cli, env, calls } = t3Home({ origin: "http://127.0.0.1:3773" });
    const issued = await createLocalSignInCode(cli, env);
    expect(issued.code).toBe("SECRET123456");
    expect(calls()).toEqual(["auth pairing create --ttl 5m --label Hark sign-in --json"]);
    await issued.revoke();
    expect(calls()[1]).toBe("auth pairing revoke cred-1");
  });

  it("reports the t3 command's error", async () => {
    const { cli, env } = t3Home({
      script: 'echo "starting" >&2; echo "No T3 Code data here" >&2; exit 1',
    });
    await expect(createLocalSignInCode(cli, env)).rejects.toThrow("No T3 Code data here");
  });

  it("rejects output without a code", async () => {
    const { cli, env } = t3Home({ script: "echo not json" });
    await expect(createLocalSignInCode(cli, env)).rejects.toThrow("did not print JSON");
    const empty = t3Home({ script: 'echo \'{"id":"x"}\'' });
    await expect(createLocalSignInCode(empty.cli, empty.env)).rejects.toThrow("printed no code");
  });

  it("a failed revoke does not throw", async () => {
    const { cli, env } = t3Home({
      script: `if [ "$3" = create ]; then echo '{"id":"cred-1","credential":"C"}'; else exit 3; fi`,
    });
    const issued = await createLocalSignInCode(cli, env);
    await expect(issued.revoke()).resolves.toBeUndefined();
  });
});
