import { type Run, type T3Cli, t3Invocation } from "./t3-locate.ts";

/**
 * When T3 Code runs on this computer, its own `t3` command can issue the one-time sign-in code
 * that the approval page would otherwise ask for. Anyone who can run it already controls T3 Code,
 * so using it grants nothing new.
 */

export interface LocalSignInCode {
  code: string;
  /** Withdraws the code if it was not used. */
  revoke(): Promise<void>;
}

const TIMEOUT_MS = 30_000;

async function runT3(
  cli: T3Cli,
  args: string[],
  run: Run,
  env: NodeJS.ProcessEnv,
  home: string,
): Promise<string> {
  const invocation = t3Invocation(cli, args, env, home);
  let result;
  try {
    result = await run(invocation.file, invocation.args, {
      ...invocation.options,
      timeoutMs: TIMEOUT_MS,
    });
  } catch (error) {
    throw new Error((error as Error).message);
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim().split(/\r?\n/).at(-1)?.trim();
    throw new Error(detail || `t3 exited with code ${result.code}`);
  }
  return result.stdout;
}

/** Issues a single-use T3 Code sign-in code that expires after five minutes. */
export async function createLocalSignInCode(
  cli: T3Cli,
  run: Run,
  options: { env: NodeJS.ProcessEnv; home: string },
): Promise<LocalSignInCode> {
  const output = await runT3(
    cli,
    ["auth", "pairing", "create", "--ttl", "5m", "--label", "Hark", "--json"],
    run,
    options.env,
    options.home,
  );
  let parsed: { id?: unknown; credential?: unknown };
  try {
    // A login shell may print a banner first: the JSON is the last line that parses.
    const line = output
      .trim()
      .split(/\r?\n/)
      .reverse()
      .find((candidate) => candidate.trim().startsWith("{"));
    parsed = JSON.parse(line ?? output) as typeof parsed;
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
      /^[\w-]+$/.test(id)
        ? runT3(cli, ["auth", "pairing", "revoke", id], run, options.env, options.home).then(
            () => {},
            () => {},
          )
        : Promise.resolve(),
  };
}
