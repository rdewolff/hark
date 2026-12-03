import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { discoverT3Origin } from "./state.ts";

/**
 * When T3 Code runs on this computer, its own `t3` command can issue the one-time sign-in code
 * that the approval page would otherwise ask for. Anyone who can run it already controls T3 Code,
 * so using it grants nothing new.
 */

/** The `t3` command T3 Code installs, if the T3 Code server at `origin` runs on this computer. */
export function localT3Cli(origin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const running = discoverT3Origin(env);
  if (!running || normalize(running) !== normalize(origin)) return null;
  const t3Home = env.T3CODE_HOME ?? join(homedir(), ".t3");
  for (const candidate of [env.T3CODE_CLI_PATH, join(t3Home, "bin", "t3")]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export interface LocalSignInCode {
  code: string;
  /** Withdraws the code if it was not used. */
  revoke(): Promise<void>;
}

/** Issues a single-use T3 Code sign-in code that expires after five minutes. */
export async function createLocalSignInCode(
  cli: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalSignInCode> {
  const output = await run(
    cli,
    ["auth", "pairing", "create", "--ttl", "5m", "--label", "Hark sign-in", "--json"],
    env,
  );
  let parsed: { id?: unknown; credential?: unknown };
  try {
    parsed = JSON.parse(output) as typeof parsed;
  } catch {
    throw new Error("`t3 auth pairing create` did not print JSON.");
  }
  const { id, credential } = parsed;
  if (typeof id !== "string" || typeof credential !== "string") {
    throw new Error("`t3 auth pairing create` printed no code.");
  }
  return {
    code: credential,
    revoke: () =>
      run(cli, ["auth", "pairing", "revoke", id], env).then(
        () => {},
        () => {},
      ),
  };
}

function normalize(origin: string): string {
  try {
    const url = new URL(origin);
    const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
    return `${url.protocol}//${host}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
  } catch {
    return origin;
  }
}

function run(file: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: 30_000, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr).trim().split("\n").at(-1) || error.message;
        reject(new Error(detail));
      } else {
        resolve(String(stdout));
      }
    });
  });
}
