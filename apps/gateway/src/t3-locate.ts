import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

import { type Config, pidAlive } from "./state.ts";

/**
 * Finding the T3 Code server Hark controls, and T3 Code's own `t3` command, which can issue the
 * one-time sign-in code that the approval page would otherwise ask for. Anyone who can run `t3`
 * already controls T3 Code, so using it grants nothing new.
 */

export type T3Cli =
  /** A script or binary run directly. */
  | { via: "exec"; file: string }
  /** A Windows .cmd or .bat, run through cmd.exe. */
  | { via: "cmd"; file: string }
  /** Inside a WSL distro, reached through `wsl.exe -- bash -l -s`. */
  | { via: "wsl"; distro: string | null; file: string; home: string };

export interface T3Target {
  /** "native" | `wsl:${distro ?? "default"}` */
  id: string;
  kind: "native" | "wsl";
  label: string;
  /** The T3 home as that side sees it. */
  home: string;
  /** `null` when not running. */
  origin: string | null;
  running: boolean;
  serverVersion: string | null;
  cli: T3Cli | null;
}

export interface RunOptions {
  input?: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  /** `windowsVerbatimArguments`: the arguments are passed exactly as given. */
  verbatim?: boolean;
}

export type Run = (
  file: string,
  args: string[],
  options: RunOptions,
) => Promise<{ code: number; stdout: string; stderr: string }>;

const OUTPUT_CAP = 1 << 20;

/** `child_process.spawn` with no shell, hidden on Windows, stdin text, a timeout and 1 MB of output. */
export const defaultRun: Run = (file, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env: options.env ?? process.env,
      windowsHide: true,
      windowsVerbatimArguments: options.verbatim ?? false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk.slice(0, OUTPUT_CAP - stdout.length);
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk.slice(0, OUTPUT_CAP - stderr.length);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`${file} did not finish in ${options.timeoutMs / 1000} s`));
      else resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });

// ---------------------------------------------------------------------------
// Paths

function pathFor(platform: NodeJS.Platform) {
  return platform === "win32" ? win32 : posix;
}

function userHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  return (platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
}

/** `config.t3Home ?? T3CODE_HOME ?? ~/.t3`. A GUI app sees no shell variables, hence the config key. */
export function t3HomeFor(
  env: NodeJS.ProcessEnv,
  config: Pick<Config, "t3Home">,
  platform: NodeJS.Platform = process.platform,
): string {
  return config.t3Home ?? env.T3CODE_HOME ?? pathFor(platform).join(userHome(env, platform), ".t3");
}

/** Characters cmd.exe would interpret inside the one command line Hark gives it. */
const CMD_UNSAFE = /["%^&|<>!\p{Cc}]/u;

function cliFromFile(file: string, platform: NodeJS.Platform): T3Cli | null {
  if (platform === "win32" && /\.(cmd|bat)$/i.test(file)) {
    if (CMD_UNSAFE.test(file)) return null;
    return { via: "cmd", file };
  }
  return { via: "exec", file };
}

/** T3 Code's `t3` command on this side (§8.2 of the desktop spec): the first existing file wins. */
export function findT3Cli(options: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  exists?: (path: string) => boolean;
}): T3Cli | null {
  const { env, platform, home } = options;
  const exists = options.exists ?? existsSync;
  const path = pathFor(platform);
  const user = userHome(env, platform);
  const searchPath = (env.PATH ?? env.Path ?? "")
    .split(platform === "win32" ? ";" : ":")
    .filter(Boolean);
  const candidates: string[] = [];
  if (env.T3CODE_CLI_PATH) candidates.push(env.T3CODE_CLI_PATH);
  if (platform === "win32") {
    candidates.push(path.join(home, "bin", "t3.cmd"));
    candidates.push(path.join(user, ".local", "bin", "t3.cmd"));
    for (const dir of searchPath)
      candidates.push(path.join(dir, "t3.cmd"), path.join(dir, "t3.exe"));
  } else {
    candidates.push(path.join(home, "bin", "t3"));
    candidates.push(path.join(user, ".local", "bin", "t3"), path.join(user, "bin", "t3"));
    for (const dir of [...searchPath, "/opt/homebrew/bin", "/usr/local/bin"])
      candidates.push(path.join(dir, "t3"));
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return cliFromFile(candidate, platform);
  }
  return null;
}

/** How to run `t3 <args>` for a given command: file, arguments and options for `Run`. */
export function t3Invocation(
  cli: T3Cli,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  home: string,
): { file: string; args: string[]; options: Omit<RunOptions, "timeoutMs"> } {
  for (const arg of args)
    if (!/^[\w.:-]+$/.test(arg)) throw new Error(`Refusing to pass ${JSON.stringify(arg)} to t3.`);
  switch (cli.via) {
    case "exec":
      return { file: cli.file, args: [...args], options: { env: { ...env, T3CODE_HOME: home } } };
    case "cmd":
      // Node refuses to spawn .cmd files without a shell, so cmd.exe is run explicitly, with one
      // command line whose path was checked for shell characters and whose arguments are constants.
      return {
        file: env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
        args: ["/d", "/s", "/c", `""${cli.file}" ${args.join(" ")}"`],
        options: { env: { ...env, T3CODE_HOME: home }, verbatim: true },
      };
    case "wsl":
      return {
        file: "wsl.exe",
        args: [...(cli.distro ? ["-d", cli.distro] : []), "--", "bash", "-l", "-s"],
        options: {
          env,
          input: `T3CODE_HOME=${shellQuote(cli.home)} ${shellQuote(cli.file)} ${args.join(" ")}\n`,
        },
      };
  }
}

/** Single-quotes a value for a POSIX shell. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

// ---------------------------------------------------------------------------
// The running server

interface RuntimeRecord {
  pid?: unknown;
  origin?: unknown;
  serverVersion?: unknown;
  port?: unknown;
}

function readRecord(path: string): RuntimeRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as RuntimeRecord) : null;
  } catch {
    return null;
  }
}

/** The server at `origin` says it is T3 Code: its MCP resource metadata, within 1.5 seconds. */
export async function identifiesAsT3(
  origin: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1_500,
): Promise<boolean> {
  try {
    const response = await fetchImpl(`${origin}/.well-known/oauth-protected-resource/mcp`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) return false;
    const body = (await response.json()) as { resource_name?: unknown };
    return body.resource_name === "T3 Code";
  } catch {
    return false;
  }
}

/** The numeric x.y.z of a version is at least 0.1.13. Unknown versions are given the benefit. */
export function versionSupported(version: string | null, minimum = "0.1.13"): boolean {
  if (!version) return true;
  const parse = (text: string) =>
    (/(\d+)\.(\d+)\.(\d+)/.exec(text) ?? []).slice(1, 4).map(Number) as number[];
  const have = parse(version);
  const need = parse(minimum);
  if (have.length !== 3) return true;
  for (let i = 0; i < 3; i += 1) {
    if (have[i]! !== need[i]!) return have[i]! > need[i]!;
  }
  return true;
}

export interface LocateOptions {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  config: Pick<Config, "t3Home" | "t3Target">;
  run: Run;
  fetchImpl?: typeof fetch;
  exists?: (path: string) => boolean;
}

/**
 * The native target always exists. It is running when `<home>/userdata/server-runtime.json`
 * parses, its pid is alive, and its origin identifies as T3 Code: a killed server leaves its
 * record behind, and another process may own its port by now.
 */
export async function locateNative(options: LocateOptions): Promise<T3Target> {
  const home = t3HomeFor(options.env, options.config, options.platform);
  const record = readRecord(
    pathFor(options.platform).join(home, "userdata", "server-runtime.json"),
  );
  const pid = typeof record?.pid === "number" ? record.pid : null;
  const recorded = typeof record?.origin === "string" ? record.origin.replace(/\/$/, "") : null;
  const running =
    recorded !== null &&
    pid !== null &&
    pidAlive(pid) &&
    (await identifiesAsT3(recorded, options.fetchImpl));
  return {
    id: "native",
    kind: "native",
    label: "This computer",
    home,
    origin: running ? recorded : null,
    running,
    serverVersion:
      running && typeof record?.serverVersion === "string" ? record.serverVersion : null,
    cli: findT3Cli({
      env: options.env,
      platform: options.platform,
      home,
      ...(options.exists ? { exists: options.exists } : {}),
    }),
  };
}

/** Every T3 Code Hark could control. WSL targets are added on Windows (§8.3). */
export async function locateT3(options: LocateOptions): Promise<T3Target[]> {
  return [await locateNative(options)];
}

/** `config.t3Target`, or the native target when it runs, or the only running one. */
export function selectTarget(
  targets: readonly T3Target[],
  configured: string | null,
): T3Target | null {
  if (configured) return targets.find((target) => target.id === configured) ?? null;
  const native = targets.find((target) => target.id === "native");
  if (native?.running) return native;
  const running = targets.filter((target) => target.running);
  if (running.length === 1) return running[0]!;
  return native ?? null;
}
