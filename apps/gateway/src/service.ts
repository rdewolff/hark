import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { Server } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import type { DoctorCheck, DoctorResult, ListenError } from "@hark/core/wire";
import type { Hono } from "hono";

import { Gateway, GatewayError } from "./gateway.ts";
import { log } from "./log.ts";
import { createApp, type Env } from "./server.ts";
import {
  acquireGatewayLock,
  type Config,
  CredentialStore,
  configPath,
  GatewayBlockedError,
  type GatewayLock,
  harkHome,
  InvalidFileError,
  loadConfig,
  readConfigFile,
  readLock,
  type Sealer,
  VERSION,
  writeFileAtomic,
} from "./state.ts";
import { createLocalSignInCode, type LocalSignInCode } from "./local-t3.ts";
import {
  type AccessLevel,
  ACCESS_LEVELS,
  discover,
  login,
  revokeToken,
  T3AuthError,
  T3Client,
  type T3Grant,
} from "./t3.ts";
import {
  defaultRun,
  locateT3,
  resolveT3Origin,
  type Run,
  sameOrigin,
  selectTarget,
  type T3Target,
  versionSupported,
} from "./t3-locate.ts";

/**
 * The operations `hark` and the desktop app share. They return values and throw; they never
 * print, prompt or exit. The CLI keeps argument parsing, prompts and printing.
 */

/** What an operation works on. The CLI builds one from the files; the app passes its running gateway's. */
export interface HarkContext {
  home: string;
  env: NodeJS.ProcessEnv;
  config: Config;
  credentials: CredentialStore;
  /** Runs `t3`, `tailscale` and `wsl.exe`; tests pass a fake. */
  run?: Run;
  platform?: NodeJS.Platform;
  /** Already located targets, to skip locating again. */
  targets?: T3Target[];
  fetchImpl?: typeof fetch;
  /** Whether the web app is built, for the doctor's last lines. */
  webBuilt?: boolean;
}

/** The context the CLI works on: the files under `HARK_HOME`. */
export function cliContext(env: NodeJS.ProcessEnv = process.env): HarkContext {
  const home = harkHome(env);
  return { home, env, config: loadConfig(home), credentials: new CredentialStore(home) };
}

/** Every T3 Code Hark could control, as seen from this context. */
export function locate(context: HarkContext): Promise<T3Target[]> {
  return locateT3({
    env: context.env,
    platform: context.platform ?? process.platform,
    config: context.config,
    run: context.run ?? defaultRun,
    ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
  });
}

// ---------------------------------------------------------------------------
// sign-in

/** Crockford base32, 8 characters: a Hark pairing code (for phones), not a T3 Code one. */
const HARK_PAIRING_CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/;

function looksLikeHarkCode(code: string): boolean {
  const normalized = code
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return HARK_PAIRING_CODE.test(normalized);
}

/**
 * Signs Hark in to T3 Code. Without a code, T3 Code's own `t3` command issues one, so the user
 * sees no code at all. Throws `GatewayError`s with the codes the setup screen explains.
 */
export async function signIn(
  context: HarkContext,
  request: { access: AccessLevel; target?: string; code?: string },
): Promise<{ access: AccessLevel; expiresAt: string; t3Target: string | null }> {
  if (!ACCESS_LEVELS.includes(request.access))
    throw new GatewayError(
      "bad_request",
      `access must be one of ${ACCESS_LEVELS.join(", ")}.`,
      400,
    );
  const code = request.code?.trim();
  if (code && looksLikeHarkCode(code))
    throw new GatewayError(
      "t3_wrong_code_kind",
      "That is a Hark pairing code, for phones. This field needs a code from T3 Code.",
      400,
    );

  // 1. The target. With `config.t3Origin` the gateway talks to that address and no other, so the
  //    sign-in is made there: through the local T3 Code when that is its address, otherwise with
  //    a code from the T3 Code that answers there.
  const targets = context.targets ?? (await locate(context));
  let target = request.target
    ? (targets.find((candidate) => candidate.id === request.target) ?? null)
    : selectTarget(targets, context.config.t3Target);
  const fixed = context.config.t3Origin?.replace(/\/$/, "") ?? null;
  let origin: string;
  if (fixed !== null && !(target?.running && sameOrigin(target.origin, fixed))) {
    if (!code)
      throw new GatewayError(
        "t3_cli_missing",
        `Hark is set to the T3 Code at ${fixed} (\`t3Origin\` in config.json), so it needs a code from that T3 Code.`,
        409,
      );
    target = null;
    origin = fixed;
  } else {
    if (!target?.running || !target.origin) {
      if (target?.kind === "native" && !existsSync(target.home))
        throw new GatewayError("t3_not_installed", "T3 Code isn't on this computer yet.", 409);
      throw new GatewayError("t3_not_running", "Open T3 Code. This step continues by itself.", 409);
    }
    if (!versionSupported(target.serverVersion))
      throw new GatewayError(
        "t3_too_old",
        `T3 Code ${target.serverVersion} is too old. Hark needs 0.1.13 or newer. Update T3 Code, then come back.`,
        409,
      );
    origin = target.origin;
  }

  // 2. A code from `t3`, unless one was given.
  let local: LocalSignInCode | undefined;
  let pairingCode = code;
  if (!pairingCode) {
    if (!target?.cli)
      throw new GatewayError(
        "t3_cli_missing",
        "Hark couldn't find T3 Code's `t3` command, so it needs a code this once.",
        409,
      );
    try {
      local = await createLocalSignInCode(target.cli, context.run ?? defaultRun, {
        env: context.env,
        home: target.home,
      });
    } catch (error) {
      throw new GatewayError("t3_cli_failed", (error as Error).message, 502);
    }
    pairingCode = local.code;
  }

  // 3. The sign-in itself.
  let grant: T3Grant;
  try {
    grant = await login({
      origin,
      pairingCode,
      access: request.access,
      ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
    });
  } catch (error) {
    await local?.revoke();
    if (error instanceof T3AuthError)
      throw new GatewayError(
        "t3_refused",
        error.message.replace(/^T3 Code did not approve the sign-in: /, ""),
        400,
      );
    throw new GatewayError("t3_not_running", (error as Error).message, 502);
  }

  // 4. Store it, and end the one it replaces.
  const previous = context.credentials.read().t3;
  try {
    context.credentials.update((current) => ({ ...current, t3: grant }));
  } catch (error) {
    await revokeToken(grant.origin, grant.accessToken, context.fetchImpl);
    if ((error as Error).name === "SealError")
      throw new GatewayError("keychain_failed", "Hark couldn't save to the system keychain.", 500);
    throw error;
  }
  if (previous && previous.accessToken !== grant.accessToken)
    await revokeToken(previous.origin, previous.accessToken, context.fetchImpl);

  // 5. Remember which T3 Code voice controls.
  const t3Target = !target ? context.config.t3Target : target.id === "native" ? null : target.id;
  if (t3Target !== context.config.t3Target) {
    const raw = readConfigFile(context.home);
    writeFileAtomic(configPath(context.home), `${JSON.stringify({ ...raw, t3Target }, null, 2)}\n`);
  }
  return { access: request.access, expiresAt: grant.expiresAt, t3Target };
}

// ---------------------------------------------------------------------------
// doctor

/** The checks `hark doctor` prints, as data. */
export async function runDoctor(context: HarkContext): Promise<DoctorResult> {
  const checks: DoctorCheck[] = [];
  const line = (id: string, pass: boolean | "warn", text: string) =>
    checks.push({ id, level: pass === true ? "pass" : pass === "warn" ? "warn" : "fail", text });
  const { config, env } = context;
  const fetchImpl = context.fetchImpl ?? fetch;
  const credentials = context.credentials.read();
  // Without the app's sealer (the command line), what vault.json holds cannot be read.
  const vault = context.credentials.sealer ? null : context.credentials.readVault();
  const KEPT = "kept by the Hark app (not readable from the command line)";

  // The app prefers its stored key; the command line prefers the variable.
  const key = context.credentials.sealer
    ? credentials.openaiApiKey || env.OPENAI_API_KEY
    : env.OPENAI_API_KEY || credentials.openaiApiKey;
  if (!key && vault?.openaiApiKey) line("openai", "warn", `OpenAI API key: ${KEPT}`);
  else if (!key)
    line("openai", false, "OpenAI API key: missing (set OPENAI_API_KEY or run `hark login`)");
  else {
    try {
      const response = await fetchImpl(
        `${config.live.baseUrl}/models/${encodeURIComponent(config.live.model)}`,
        {
          headers: { authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (response.ok)
        line("openai", true, `OpenAI API key works and can use ${config.live.model}`);
      else if (response.status === 401) line("openai", false, "OpenAI API key: rejected (401)");
      else
        line(
          "openai",
          false,
          `OpenAI API key: ${config.live.model} is not available to this key (${response.status})`,
        );
    } catch (error) {
      line("openai", false, `OpenAI: not reachable (${(error as Error).message})`);
    }
  }

  let origin: string | undefined;
  try {
    const targets = context.targets ?? (await locate(context));
    const found = resolveT3Origin({
      configured: config.t3Origin,
      grantOrigin: credentials.t3?.origin ?? null,
      targets,
      t3Target: config.t3Target,
    });
    if (!found)
      throw new Error(
        "No running T3 Code server found. Start T3 Code, or pass --origin http://host:port.",
      );
    origin = found.replace(/\/$/, "");
    await discover(origin, fetchImpl);
    line("t3", true, `T3 Code reachable at ${origin}`);
  } catch (error) {
    line("t3", false, `T3 Code: ${(error as Error).message}`);
  }

  const grant = credentials.t3;
  if (!grant && vault?.t3) line("t3_sign_in", "warn", `T3 Code sign-in: ${KEPT}`);
  else if (!grant) line("t3_sign_in", false, "T3 Code sign-in: missing (run `hark login`)");
  else {
    const days = (Date.parse(grant.expiresAt) - Date.now()) / 86_400_000;
    if (days <= 0) line("t3_sign_in", false, "T3 Code sign-in: expired (run `hark login`)");
    else
      line(
        "t3_sign_in",
        days < 7 ? "warn" : true,
        `T3 Code sign-in: ${Math.floor(days)} days left${grant.access ? `, access ${grant.access}` : ""}`,
      );
  }

  if (grant && origin && Date.parse(grant.expiresAt) > Date.now()) {
    const client = new T3Client(origin, grant.accessToken, fetchImpl);
    try {
      const tools = await client.listTools();
      line("t3_tools", true, `T3 Code tools: ${tools.length}`);
    } catch (error) {
      line("t3_tools", false, `T3 Code tools/list: ${(error as Error).message}`);
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 8_000);
    try {
      let active = false;
      await client
        .streamEvents("thread.run_settled", {
          cursor: null,
          signal: abort.signal,
          onActive: () => {
            active = true;
            abort.abort();
          },
          onEvent: () => {},
        })
        .catch((error: Error) => {
          if (!active) throw error;
        });
      line(
        "t3_events",
        active,
        active ? "T3 Code event stream opens" : "T3 Code event stream: no answer",
      );
    } catch (error) {
      line("t3_events", false, `T3 Code event stream: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  if (context.webBuilt !== undefined)
    line(
      "web",
      context.webBuilt ? true : "warn",
      context.webBuilt ? "Web app built" : "Web app not built (pnpm build)",
    );
  if (config.publicUrl)
    line(
      "public_url",
      config.publicUrl.startsWith("https://") ? true : "warn",
      `Public address ${config.publicUrl}${config.publicUrl.startsWith("https://") ? "" : " is not HTTPS; phones need HTTPS for the microphone"}`,
    );
  else line("public_url", "warn", "No publicUrl: only this machine can use Hark");
  line(
    "devices",
    true,
    `${credentials.devices.length} paired device${credentials.devices.length === 1 ? "" : "s"}`,
  );
  if (vault) {
    const holder = readLock(context.home);
    if (holder?.host === "app")
      line("app", true, `The Hark app is running the gateway (pid ${holder.pid})`);
    else line("app", "warn", "The Hark app is not running, so neither is its gateway");
  }
  return { ok: checks.every((check) => check.level !== "fail"), checks };
}

// ---------------------------------------------------------------------------
// serve

export interface StartOptions {
  /** Default `harkHome(env)`. */
  home?: string;
  env?: NodeJS.ProcessEnv;
  host: "app" | "cli";
  webRoot?: string;
  /** The CLI needs its port and fails without it. The app keeps running: its own window does not use the port. */
  requireListen: boolean;
  /** Command-line overrides of `config.json`. */
  override?: Partial<Pick<Config, "listen" | "history">>;
  /** The app's `safeStorage` sealer: secrets go to vault.json. */
  sealer?: Sealer;
  /** Test hook: how long to wait before taking over a lock whose holder looks asleep. */
  staleLockWaitMs?: number;
  /** Runs `t3`, `tailscale` and `wsl.exe`; tests pass a fake. */
  run?: Run;
  platform?: NodeJS.Platform;
  /** Test hooks. */
  persist?: boolean;
  fetchImpl?: typeof fetch;
  appOptions?: { heartbeatMs?: number; streamMaxMs?: number };
}

export interface ListenStatus {
  address: string;
  ok: boolean;
  error: ListenError;
}

export interface RunningGateway {
  gateway: Gateway;
  /** What the desktop app's scheme handler calls. */
  app: Hono<Env>;
  /** The TCP listener's state. */
  listen(): ListenStatus;
  /** Closes the listener and listens on another address. */
  relisten(address: string): Promise<ListenStatus>;
  /** Ends the call, flushes state, closes the listener, releases the lock. */
  stop(): Promise<void>;
}

/** `host:port`, or a bare port on 127.0.0.1. */
export function parseListen(listen: string): { host: string; port: number } {
  const [host, portText] = listen.includes(":")
    ? [listen.slice(0, listen.lastIndexOf(":")), listen.slice(listen.lastIndexOf(":") + 1)]
    : ["127.0.0.1", listen];
  const port = Number(portText);
  if (portText === "" || !Number.isInteger(port) || port < 0 || port > 65_535)
    throw new Error(`Invalid listen address: ${listen}`);
  return { host: host.replace(/^\[(.*)\]$/, "$1"), port };
}

export class ListenFailure extends Error {
  override readonly name = "ListenFailure";
  readonly code: NonNullable<ListenError>;
  readonly address: string;
  constructor(code: NonNullable<ListenError>, address: string, detail?: string) {
    super(
      code === "in_use"
        ? `${address} is already in use by another program.`
        : code === "denied"
          ? `Not allowed to listen on ${address}.`
          : `Could not listen on ${address}${detail ? ` (${detail})` : ""}.`,
    );
    this.code = code;
    this.address = address;
  }
}

function listenOn(app: Hono<Env>, address: string): Promise<Server> {
  const { host, port } = parseListen(address);
  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(
        error.code === "EADDRINUSE"
          ? new ListenFailure("in_use", address)
          : error.code === "EACCES" || error.code === "EPERM"
            ? new ListenFailure("denied", address)
            : // An address this computer does not have right now (a network that is down), a
              // name that does not resolve: the gateway still runs, without that listener.
              new ListenFailure("unavailable", address, error.code ?? error.message),
      );
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    // Event streams hold their connections open; end them so the port frees now.
    server.closeAllConnections();
  });
}

/**
 * Loads the config, builds the gateway and its app, listens, and starts following T3 Code.
 * `hark serve` and the desktop app both start the gateway this way.
 */
export async function startGateway(options: StartOptions): Promise<RunningGateway> {
  const env = options.env ?? process.env;
  const home = options.home ?? harkHome(env);

  // 1. Every file must parse before anything starts.
  let config: Config;
  try {
    config = { ...loadConfig(home), ...options.override };
    const store = new CredentialStore(home, options.sealer);
    store.readFile();
    store.readVault();
  } catch (error) {
    if (error instanceof InvalidFileError)
      throw new GatewayBlockedError({
        reason: "invalid_file",
        file: error.file,
        message: error.detail,
      });
    throw error;
  }

  // 2. One gateway per folder.
  const instance = randomBytes(8).toString("hex");
  const lock = await acquireGatewayLock(
    home,
    { host: options.host, version: VERSION, listen: config.listen, instance },
    options.staleLockWaitMs === undefined ? {} : { staleWaitMs: options.staleLockWaitMs },
  );

  try {
    // 3. A 0.1.0 gateway takes no lock: it answers health without an instance id.
    const older = await probeHealth(config.listen, options.fetchImpl);
    if (older && !older.instance)
      throw new GatewayBlockedError({
        reason: "other_gateway",
        other: { pid: null, host: "cli", version: older.version },
      });
    return await startLocked(options, { env, home, config, instance, lock });
  } catch (error) {
    lock.release();
    throw error;
  }
}

/** `GET http://<listen>/v1/health`, 800 ms; `null` when nothing Hark-like answers. */
async function probeHealth(
  listen: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ version: string | null; instance: string | null } | null> {
  let host: string;
  let port: number;
  try {
    ({ host, port } = parseListen(listen));
  } catch {
    return null;
  }
  if (port === 0) return null;
  if (host === "0.0.0.0" || host === "::" || host === "") host = "127.0.0.1";
  try {
    const response = await fetchImpl(
      `http://${host.includes(":") ? `[${host}]` : host}:${port}/v1/health`,
      { signal: AbortSignal.timeout(800) },
    );
    const body = (await response.json()) as { ok?: unknown; version?: unknown; instance?: unknown };
    if (body.ok !== true) return null;
    return {
      version: typeof body.version === "string" ? body.version : null,
      instance: typeof body.instance === "string" ? body.instance : null,
    };
  } catch {
    return null;
  }
}

async function startLocked(
  options: StartOptions,
  context: {
    env: NodeJS.ProcessEnv;
    home: string;
    config: Config;
    instance: string;
    lock: GatewayLock;
  },
): Promise<RunningGateway> {
  const { env, home, config, instance, lock } = context;
  const gateway = new Gateway({
    config,
    home,
    env,
    host: options.host,
    instance,
    ...(options.sealer ? { sealer: options.sealer } : {}),
    preferStoredKey: options.host === "app",
    ...(options.run ? { run: options.run } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.persist === undefined ? {} : { persist: options.persist }),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  let server: Server | undefined;
  let status: ListenStatus = { address: config.listen, ok: false, error: null };
  // One at a time: two overlapping changes would each close the other's listener or leak one.
  let relistening: Promise<unknown> = Promise.resolve();
  const relisten = async (address: string): Promise<ListenStatus> => {
    parseListen(address);
    const next = relistening.then(async () => {
      const previous = server;
      server = undefined;
      status = { address, ok: false, error: null };
      await closeServer(previous);
      return listen(address);
    });
    relistening = next.catch(() => {});
    return next;
  };
  const app = createApp(gateway, {
    ...(options.webRoot ? { webRoot: options.webRoot } : {}),
    ...options.appOptions,
    admin: {
      gateway,
      env,
      listen: () => status,
      relisten,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      webBuilt: options.webRoot !== undefined && existsSync(options.webRoot),
    },
  });

  const listen = async (address: string): Promise<ListenStatus> => {
    try {
      server = await listenOn(app, address);
      // Port 0 asks for any free port; report the one given.
      const bound = server.address();
      const actual =
        typeof bound === "object" && bound && parseListen(address).port === 0
          ? `${address.slice(0, address.lastIndexOf(":"))}:${bound.port}`
          : address;
      status = { address: actual, ok: true, error: null };
    } catch (error) {
      if (!(error instanceof ListenFailure) || options.requireListen) throw error;
      log.warn(`Not listening: ${error.message}`);
      status = { address, ok: false, error: error.code };
    }
    return status;
  };
  await listen(config.listen);
  gateway.start();

  let stopped = false;
  return {
    gateway,
    app,
    listen: () => status,
    relisten,
    async stop() {
      if (stopped) return;
      stopped = true;
      const closing = closeServer(server);
      try {
        await gateway.stop();
        await closing;
      } finally {
        lock.release();
      }
    },
  };
}
