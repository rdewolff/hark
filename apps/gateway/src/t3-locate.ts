import { type ChildProcess, spawn } from "node:child_process";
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
    // On a timeout the wait ends here, not at "close": a wrapper's own child can keep the pipes
    // open long after the wrapper is killed.
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      reject(new Error(`${file} did not finish in ${options.timeoutMs / 1000} s`));
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (!timedOut) resolve({ code: code ?? 1, stdout, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });

/** Ends a child that ran out of time, and on Windows what it started (`cmd.exe /c t3.cmd`). */
function killTree(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid) {
    try {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      })
        .on("error", () => child.kill())
        .unref();
      return;
    } catch {
      // fall through to a plain kill
    }
  }
  child.kill("SIGKILL");
}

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
        file: wslExe(env),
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

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function parseObject<T>(text: string | null): T | null {
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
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
  /** Reads a text file, `null` when missing; tests pass a fake. */
  read?: (path: string) => string | null;
}

/**
 * The native target always exists. It is running when `<home>/userdata/server-runtime.json`
 * parses, its pid is alive, and its origin identifies as T3 Code: a killed server leaves its
 * record behind, and another process may own its port by now.
 */
export async function locateNative(options: LocateOptions): Promise<T3Target> {
  const home = t3HomeFor(options.env, options.config, options.platform);
  const record = parseObject<RuntimeRecord>(
    (options.read ?? readText)(
      pathFor(options.platform).join(home, "userdata", "server-runtime.json"),
    ),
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

/** Every T3 Code Hark could control: the native one, and on Windows a WSL one when asked (§8.3). */
export async function locateT3(options: LocateOptions): Promise<T3Target[]> {
  const native = await locateNative(options);
  if (options.platform !== "win32") return [native];
  const wsl = wslWanted(options, native.home);
  if (!wsl) return [native];
  return [native, await locateWsl(options, wsl.distro)];
}

// ---------------------------------------------------------------------------
// WSL (Windows only)

/** T3 Code's own pattern for a distro name, checked before the name is passed to wsl.exe. */
export const DISTRO_NAME = /^(?!\.{1,2}$)[\w.-](?:[\w .-]*[\w.-])?$/;

/**
 * Whether to look at WSL at all, since probing a stopped distro starts it: T3 Code's desktop
 * settings enable its WSL backend, or the user chose a WSL target in setup.
 */
export function wslWanted(
  options: Pick<LocateOptions, "config" | "read">,
  nativeHome: string,
): { distro: string | null } | null {
  const configured = options.config.t3Target;
  if (configured?.startsWith("wsl:")) {
    const name = configured.slice(4);
    return { distro: name === "default" ? null : name };
  }
  const settings = parseObject<{
    wslBackendEnabled?: unknown;
    wslMode?: unknown;
    wslDistro?: unknown;
  }>((options.read ?? readText)(win32.join(nativeHome, "userdata", "desktop-settings.json")));
  if (!settings) return null;
  const enabled =
    settings.wslBackendEnabled === true ||
    (settings.wslBackendEnabled === undefined && settings.wslMode === "wsl");
  if (!enabled) return null;
  return {
    distro:
      typeof settings.wslDistro === "string" && settings.wslDistro.trim()
        ? settings.wslDistro.trim()
        : null,
  };
}

/** Runs inside the distro on stdin of `wsl.exe -- bash -l -s`: a login shell sees T3CODE_HOME. */
export const WSL_PROBE = `home="\${T3CODE_HOME:-$HOME/.t3}"
record="$home/userdata/server-runtime.json"
printf 'home:%s\\n' "$home"
[ -r "$record" ] && printf 'record:%s\\n' "$(tr -d '\\n' < "$record")"
pid="$(sed -n 's/.*"pid":\\([0-9]*\\).*/\\1/p' "$record" 2>/dev/null)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
  printf 'alive:1\\n'
  exe="$(readlink "/proc/$pid/exe" 2>/dev/null)"
  [ "\${exe##*/}" = t3 ] && printf 'cli:%s\\n' "$exe"
fi
for c in "$HOME/.local/bin/t3" "$(command -v t3 2>/dev/null)"; do
  [ -n "$c" ] && [ -x "$c" ] && printf 'cli:%s\\n' "$c"
done
printf 'ip:%s\\n' "$(hostname -I 2>/dev/null | cut -d' ' -f1)"
`;

export interface WslProbe {
  home: string | null;
  record: RuntimeRecord | null;
  alive: boolean;
  cli: string | null;
  ip: string | null;
}

export function parseWslProbe(stdout: string): WslProbe {
  const probe: WslProbe = { home: null, record: null, alive: false, cli: null, ip: null };
  for (const line of stdout.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (key === "home" && value) probe.home ??= value;
    else if (key === "record") probe.record ??= parseObject<RuntimeRecord>(value);
    else if (key === "alive") probe.alive = value === "1";
    else if (key === "cli" && value) probe.cli ??= value;
    else if (key === "ip" && value) probe.ip ??= value;
  }
  return probe;
}

/** `wsl.exe` by absolute path, in the Windows system folder. */
export function wslExe(env: NodeJS.ProcessEnv): string {
  return win32.join(env.SystemRoot ?? env.windir ?? "C:\\Windows", "System32", "wsl.exe");
}

function wslArgs(distro: string | null): string[] {
  return [...(distro ? ["-d", distro] : []), "--", "bash", "-l", "-s"];
}

/** The WSL target: probe the distro, then find the server on loopback or the distro's IP. */
export async function locateWsl(options: LocateOptions, distro: string | null): Promise<T3Target> {
  const target: T3Target = {
    id: `wsl:${distro ?? "default"}`,
    kind: "wsl",
    label: distro ? `WSL (${distro})` : "WSL",
    home: "~/.t3",
    origin: null,
    running: false,
    serverVersion: null,
    cli: null,
  };
  if (distro !== null && !DISTRO_NAME.test(distro)) return target;
  let probe: WslProbe;
  try {
    const result = await options.run(wslExe(options.env), wslArgs(distro), {
      input: WSL_PROBE,
      timeoutMs: 30_000,
      env: options.env,
    });
    if (result.code !== 0) return target;
    probe = parseWslProbe(result.stdout);
  } catch {
    return target; // no wsl.exe, or the distro did not start
  }
  if (probe.home) target.home = probe.home;
  if (probe.cli) target.cli = { via: "wsl", distro, file: probe.cli, home: target.home };
  const record = probe.record;
  let port = typeof record?.port === "number" ? record.port : null;
  if (port === null && typeof record?.origin === "string") {
    try {
      port = Number(new URL(record.origin).port) || null;
    } catch {
      port = null;
    }
  }
  if (!probe.alive || port === null) return target;
  // Loopback first (mirrored networking), then the distro's IP, which T3 Code's own app prefers
  // because Windows' loopback forwarding into WSL fails on some machines.
  const candidates = [`http://127.0.0.1:${port}`];
  if (probe.ip && /^[\d.]+$/.test(probe.ip)) candidates.push(`http://${probe.ip}:${port}`);
  for (const origin of candidates) {
    if (await identifiesAsT3(origin, options.fetchImpl)) {
      target.origin = origin;
      target.running = true;
      target.serverVersion =
        typeof record?.serverVersion === "string" ? record.serverVersion : null;
      break;
    }
  }
  return target;
}

/** `wsl.exe --list --verbose`: UTF-16 on most systems; parsed as T3 Code does. */
export function parseWslList(stdout: string): Array<{ name: string; isDefault: boolean }> {
  // UTF-16LE read as UTF-8: ASCII characters each followed by a NUL, and a garbled byte-order mark.
  const text = stdout
    .split(String.fromCharCode(0))
    .join("")
    .replace(/^[\uFEFF\uFFFD]+/, "");
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const out: Array<{ name: string; isDefault: boolean }> = [];
  for (const line of lines.slice(1)) {
    const isDefault = line.trimStart().startsWith("*");
    const cleaned = (isDefault ? line.trimStart().slice(1) : line).trim();
    const fields = cleaned.split(/\s{2,}/);
    if (fields.length < 3) continue;
    const name = fields[0]!.trim();
    const version = Number.parseInt(fields[2]!, 10);
    if (!DISTRO_NAME.test(name) || (version !== 1 && version !== 2)) continue;
    out.push({ name, isDefault });
  }
  return out;
}

export async function listWslDistros(
  run: Run,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Array<{ name: string; isDefault: boolean }>> {
  try {
    const result = await run(wslExe(env), ["--list", "--verbose"], { timeoutMs: 10_000 });
    return result.code === 0 ? parseWslList(result.stdout) : [];
  } catch {
    return [];
  }
}

/** Two origins name the same server (`localhost` is `127.0.0.1`). */
export function sameOrigin(a: string | null, b: string): boolean {
  const normalize = (origin: string) => {
    try {
      const url = new URL(origin);
      const host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname;
      return `${url.protocol}//${host}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
    } catch {
      return origin;
    }
  };
  return a !== null && normalize(a) === normalize(b);
}

/** Whether an address is on this computer. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Whether a sign-in was made with a T3 Code on this computer: at a loopback address, or with a
 * target chosen at sign-in (WSL, whose address changes). Only such a sign-in follows T3 Code to a
 * new port and is renewed with the local `t3` command.
 */
export function signedInLocally(grantOrigin: string, t3Target: string | null): boolean {
  return t3Target !== null || isLoopbackOrigin(grantOrigin);
}

/**
 * T3 Code's address: `config.t3Origin`; for a sign-in made on this computer, where the selected
 * T3 Code runs now; else the address the sign-in was made at.
 */
export function resolveT3Origin(input: {
  configured: string | null;
  grantOrigin: string | null;
  targets: readonly T3Target[] | null;
  t3Target: string | null;
}): string | null {
  if (input.configured) return input.configured;
  const { grantOrigin } = input;
  if (input.targets && (!grantOrigin || signedInLocally(grantOrigin, input.t3Target))) {
    const selected = selectTarget(input.targets, input.t3Target);
    if (selected?.running && selected.origin) return selected.origin;
  }
  return grantOrigin;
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
