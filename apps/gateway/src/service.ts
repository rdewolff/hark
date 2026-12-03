import type { Server } from "node:http";
import { createAdaptorServer } from "@hono/node-server";
import type { DoctorCheck, DoctorResult, ListenError } from "@hark/core/wire";
import type { Hono } from "hono";

import { Gateway } from "./gateway.ts";
import { log } from "./log.ts";
import { createApp, type Env } from "./server.ts";
import { type Config, CredentialStore, discoverT3Origin, harkHome, loadConfig } from "./state.ts";
import { discover, T3Client } from "./t3.ts";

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
  fetchImpl?: typeof fetch;
  /** Whether the web app is built, for the doctor's last lines. */
  webBuilt?: boolean;
}

/** The context the CLI works on: the files under `HARK_HOME`. */
export function cliContext(env: NodeJS.ProcessEnv = process.env): HarkContext {
  const home = harkHome(env);
  return { home, env, config: loadConfig(home), credentials: new CredentialStore(home) };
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

  const key = env.OPENAI_API_KEY ?? credentials.openaiApiKey;
  if (!key)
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
    const found = credentials.t3?.origin ?? config.t3Origin ?? discoverT3Origin(env);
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
  if (!grant) line("t3_sign_in", false, "T3 Code sign-in: missing (run `hark login`)");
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
    const client = new T3Client(config.t3Origin ?? grant.origin, grant.accessToken, fetchImpl);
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
  readonly code: "in_use" | "denied";
  readonly address: string;
  constructor(code: "in_use" | "denied", address: string) {
    super(
      code === "in_use"
        ? `${address} is already in use by another program.`
        : `Not allowed to listen on ${address}.`,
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
            : error,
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
  const config: Config = { ...loadConfig(home), ...options.override };
  // A first read surfaces a broken credentials.json before anything starts.
  new CredentialStore(home).read();

  const gateway = new Gateway({
    config,
    home,
    env,
    host: options.host,
    ...(options.persist === undefined ? {} : { persist: options.persist }),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  const app = createApp(gateway, {
    ...(options.webRoot ? { webRoot: options.webRoot } : {}),
    ...options.appOptions,
  });

  let server: Server | undefined;
  let status: ListenStatus = { address: config.listen, ok: false, error: null };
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
    async relisten(address) {
      parseListen(address);
      const previous = server;
      server = undefined;
      await closeServer(previous);
      return listen(address);
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      const closing = closeServer(server);
      await gateway.stop();
      await closing;
    },
  };
}
