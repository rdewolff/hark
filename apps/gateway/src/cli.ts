import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { serve } from "@hono/node-server";
import QRCode from "qrcode";

import { createPairingCode, formatCode, revokeDevice } from "./devices.ts";
import { Gateway } from "./gateway.ts";
import { log } from "./log.ts";
import { createApp } from "./server.ts";
import {
  type Config,
  CredentialStore,
  discoverT3Origin,
  harkHome,
  loadConfig,
  VERSION,
} from "./state.ts";
import { createLocalSignInCode, type LocalSignInCode, localT3Cli } from "./local-t3.ts";
import { ACCESS_LEVELS, type AccessLevel, discover, login, T3Client, type T3Grant } from "./t3.ts";

const HELP = `hark ${VERSION} — real-time voice control for T3 Code

Usage: hark <command> [options]

Commands
  login     Connect Hark to T3 Code and store the OpenAI API key. When T3 Code runs on
            this computer, no browser or code is needed.
              --origin <url>      T3 Code address (default: the running server)
              --access <level>    ${ACCESS_LEVELS.join(", ")} (asks when not given)
              --code <code>       T3 Code on another computer: a code from \`t3 auth pairing create\` there
              --browser           Approve on T3 Code's page in the browser instead
              --no-browser        With --browser: print the approval URL instead of opening it
  serve     Run the gateway
              --listen <host:port>  (default from config, 127.0.0.1:3774)
              --no-history          Keep no conversation turns between calls
  pair      Add a phone or browser to Hark: one-time code and QR (5 minutes)
  devices   List paired devices
  revoke    Revoke a paired device: hark revoke <id>
  doctor    Check the OpenAI key, T3 Code, the sign-in and the event stream

Files live in ${harkHome()} (HARK_HOME overrides).`;

function webRoot(): string | undefined {
  const candidates = [
    new URL("./web", import.meta.url),
    new URL("../../web/dist", import.meta.url),
  ];
  for (const candidate of candidates) {
    const path = fileURLToPath(candidate);
    if (existsSync(`${path}/index.html`)) return path;
  }
  return undefined;
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === "darwin"
      ? ["open", [url]]
      : process.platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    spawn(command, args as string[], { stdio: "ignore", detached: true })
      .on("error", () => {})
      .unref();
  } catch {
    // the URL is printed as well
  }
}

function prompt(question: string, hidden: boolean): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    if (!stdin.isTTY || !hidden) {
      let data = "";
      const onData = (chunk: Buffer) => {
        data += chunk.toString();
        const newline = data.indexOf("\n");
        if (newline !== -1) {
          stdin.off("data", onData);
          stdin.pause();
          resolve(data.slice(0, newline).trim());
        }
      };
      stdin.resume();
      stdin.on("data", onData);
      return;
    }
    let value = "";
    stdin.setRawMode(true);
    stdin.resume();
    const onKey = (chunk: Buffer) => {
      for (const char of chunk.toString()) {
        if (char === "\r" || char === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onKey);
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (char === "\u0003") process.exit(130);
        value = char === "\u007f" ? value.slice(0, -1) : value + char;
      }
    };
    stdin.on("data", onKey);
  });
}

function t3OriginFor(config: Config, flag?: string): string {
  const origin = flag ?? config.t3Origin ?? discoverT3Origin();
  if (!origin) {
    throw new Error(
      "No running T3 Code server found. Start T3 Code, or pass --origin http://host:port.",
    );
  }
  return origin.replace(/\/$/, "");
}

const ACCESS_NAMES: Record<string, string> = {
  "read-only": "read-only access",
  "approval-required": "approval-required access",
  "auto-accept-edits": "auto-accept-edits access",
  auto: "Auto access",
  "full-access": "Full access",
};

/** Asks what voice may do; only asked when Hark approves itself (the browser page has its own choice). */
async function chooseAccess(): Promise<AccessLevel> {
  if (!process.stdin.isTTY) return "auto";
  console.log("\nWhat may voice do in T3 Code?");
  console.log("  1  Auto: run and steer threads (recommended)");
  console.log(
    "  2  Full access: also create and change projects; threads started by voice run without review",
  );
  const answer = await prompt("Choose 1 or 2 [1]: ", false);
  return answer === "2" ? "full-access" : "auto";
}

async function commandLogin(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      origin: { type: "string" },
      code: { type: "string" },
      access: { type: "string" },
      browser: { type: "boolean" },
      "no-browser": { type: "boolean" },
    },
  });
  const config = loadConfig();
  const store = new CredentialStore();
  const origin = t3OriginFor(config, values.origin);
  let access = values.access as AccessLevel | undefined;
  if (access && !ACCESS_LEVELS.includes(access))
    throw new Error(`--access must be one of ${ACCESS_LEVELS.join(", ")}`);

  console.log(`Connecting Hark to T3 Code at ${origin}.`);
  let code = values.code;
  let local: LocalSignInCode | undefined;
  const cli = code || values.browser ? null : localT3Cli(origin);
  if (cli) {
    try {
      local = await createLocalSignInCode(cli);
      code = local.code;
      console.log("T3 Code runs on this computer, so no browser or code is needed.");
    } catch (error) {
      console.log(`Could not get a sign-in code from ${cli}: ${(error as Error).message}`);
      console.log("Approving in the browser instead.");
    }
  }
  if (code) {
    access ??= await chooseAccess();
  } else {
    console.log(
      "Approve Hark on the page that opens. Choose Auto, or Full access if voice should also create and change projects.",
    );
    console.log(
      "If the page asks for a sign-in code, run `hark login` on the computer that runs T3 Code instead.",
    );
  }

  let grant: T3Grant;
  try {
    grant = await login({
      origin,
      ...(code ? { pairingCode: code } : {}),
      ...(access ? { access } : {}),
      openUrl: (url) => {
        console.log(`\n  ${url}\n`);
        if (!values["no-browser"]) openBrowser(url);
        console.log("Waiting for the approval…");
      },
    });
  } catch (error) {
    await local?.revoke();
    throw error;
  }
  store.update((current) => ({ ...current, t3: grant }));
  const days = Math.round((Date.parse(grant.expiresAt) - Date.now()) / 86_400_000);
  console.log(
    `Connected${grant.access ? ` with ${ACCESS_NAMES[grant.access] ?? grant.access}` : ""}. The sign-in lasts ${days} days; run \`hark login\` again before it ends.`,
  );

  if (!process.env.OPENAI_API_KEY && !store.read().openaiApiKey) {
    if (process.stdin.isTTY) {
      const key = await prompt("OpenAI API key (sk-…, stored in credentials.json): ", true);
      if (key) {
        store.update((current) => ({ ...current, openaiApiKey: key }));
        console.log("Stored the OpenAI API key.");
      }
    } else {
      console.log("No OpenAI API key stored. Set OPENAI_API_KEY when running `hark serve`.");
    }
  }

  const running = await fetch(`http://${config.listen}/v1/health`, {
    signal: AbortSignal.timeout(1500),
  }).then(
    (response) => response.ok,
    () => false,
  );
  const paired = store.read().devices.length > 0;
  if (!running) {
    console.log(
      "\nNext: start Hark with `hark serve`, then add your phone or browser with `hark pair`.",
    );
  } else if (!paired) {
    console.log("\nHark is running. Next: add your phone or browser with `hark pair`.");
  } else {
    console.log("\nHark is running and uses the new sign-in now.");
  }
}

async function commandServe(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { listen: { type: "string" }, "no-history": { type: "boolean" } },
  });
  const loaded = loadConfig();
  const config: Config = { ...loaded, history: values["no-history"] ? false : loaded.history };
  const listen = values.listen ?? config.listen;
  const [host, portText] = listen.includes(":")
    ? [listen.slice(0, listen.lastIndexOf(":")), listen.slice(listen.lastIndexOf(":") + 1)]
    : ["127.0.0.1", listen];
  const port = Number(portText);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Invalid listen address: ${listen}`);

  const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!loopback) {
    log.warn(
      `Listening on ${host} over plain HTTP. Anyone who can reach it needs only a device token; prefer 127.0.0.1 behind \`tailscale serve\` (HTTPS).`,
    );
  }

  const gateway = new Gateway({ config });
  const credentials = gateway.credentials.read();
  if (!credentials.t3) log.warn("Not signed in to T3 Code yet. Run `hark login`.");
  if (!process.env.OPENAI_API_KEY && !credentials.openaiApiKey)
    log.warn("No OpenAI API key. Set OPENAI_API_KEY or run `hark login`.");
  const root = webRoot();
  if (!root) log.warn("The web app is not built; only the API is served.");

  const app = createApp(gateway, root ? { webRoot: root } : {});
  const server = serve({ fetch: app.fetch, hostname: host, port }, (info) => {
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${info.port}`;
    log.info(`Hark ${VERSION} listening on ${url}`);
    if (config.publicUrl) log.info(`Public address: ${config.publicUrl}`);
    log.info("Pair a device with `hark pair`.");
  });
  gateway.start();

  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info("Stopping…");
    server.close();
    await gateway.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

async function commandPair(): Promise<void> {
  const config = loadConfig();
  const { code, expiresAt } = createPairingCode(new CredentialStore());
  const base = (config.publicUrl ?? `http://${config.listen}`).replace(/\/$/, "");
  const url = `${base}/#pair=${code}`;
  console.log(
    `\nPairing code: ${formatCode(code)}  (valid until ${new Date(expiresAt).toLocaleTimeString()}, single use)\n`,
  );
  console.log(await QRCode.toString(url, { type: "terminal", small: true }));
  console.log(`  ${url}\n`);
  if (!config.publicUrl) {
    console.log(
      "No publicUrl is set, so the QR only works on this machine. To pair a phone, expose the gateway",
    );
    console.log(
      'over HTTPS (for example `tailscale serve --bg --https=8443 http://127.0.0.1:3774`) and set "publicUrl"',
    );
    console.log(`in ${harkHome()}/config.json.`);
  }
}

function commandDevices(): void {
  const devices = new CredentialStore().read().devices;
  if (!devices.length) {
    console.log("No paired devices. Pair one with `hark pair`.");
    return;
  }
  for (const device of devices) {
    console.log(
      `${device.id}  ${device.name.padEnd(28)}  paired ${device.createdAt.slice(0, 10)}  last seen ${device.lastSeenAt?.slice(0, 16).replace("T", " ") ?? "never"}`,
    );
  }
}

function commandRevoke(args: string[]): void {
  const id = args[0];
  if (!id) throw new Error("Usage: hark revoke <device id> (see `hark devices`)");
  console.log(revokeDevice(new CredentialStore(), id) ? `Revoked ${id}.` : `No device ${id}.`);
}

async function commandDoctor(): Promise<boolean> {
  let ok = true;
  const line = (pass: boolean | "warn", text: string) => {
    if (pass === false) ok = false;
    console.log(`${pass === true ? "✓" : pass === "warn" ? "!" : "✗"} ${text}`);
  };
  const config = loadConfig();
  const store = new CredentialStore();
  const credentials = store.read();

  const key = process.env.OPENAI_API_KEY ?? credentials.openaiApiKey;
  if (!key) line(false, "OpenAI API key: missing (set OPENAI_API_KEY or run `hark login`)");
  else {
    try {
      const response = await fetch(
        `${config.live.baseUrl}/models/${encodeURIComponent(config.live.model)}`,
        {
          headers: { authorization: `Bearer ${key}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (response.ok) line(true, `OpenAI API key works and can use ${config.live.model}`);
      else if (response.status === 401) line(false, "OpenAI API key: rejected (401)");
      else
        line(
          false,
          `OpenAI API key: ${config.live.model} is not available to this key (${response.status})`,
        );
    } catch (error) {
      line(false, `OpenAI: not reachable (${(error as Error).message})`);
    }
  }

  let origin: string | undefined;
  try {
    origin = t3OriginFor(config, credentials.t3?.origin ?? undefined);
    await discover(origin);
    line(true, `T3 Code reachable at ${origin}`);
  } catch (error) {
    line(false, `T3 Code: ${(error as Error).message}`);
  }

  const grant = credentials.t3;
  if (!grant) line(false, "T3 Code sign-in: missing (run `hark login`)");
  else {
    const days = (Date.parse(grant.expiresAt) - Date.now()) / 86_400_000;
    if (days <= 0) line(false, "T3 Code sign-in: expired (run `hark login`)");
    else
      line(
        days < 7 ? "warn" : true,
        `T3 Code sign-in: ${Math.floor(days)} days left${grant.access ? `, access ${grant.access}` : ""}`,
      );
  }

  if (grant && origin && Date.parse(grant.expiresAt) > Date.now()) {
    const client = new T3Client(config.t3Origin ?? grant.origin, grant.accessToken);
    try {
      const tools = await client.listTools();
      line(true, `T3 Code tools: ${tools.length}`);
    } catch (error) {
      line(false, `T3 Code tools/list: ${(error as Error).message}`);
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
      line(active, active ? "T3 Code event stream opens" : "T3 Code event stream: no answer");
    } catch (error) {
      line(false, `T3 Code event stream: ${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  line(webRoot() ? true : "warn", webRoot() ? "Web app built" : "Web app not built (pnpm build)");
  if (config.publicUrl)
    line(
      config.publicUrl.startsWith("https://") ? true : "warn",
      `Public address ${config.publicUrl}${config.publicUrl.startsWith("https://") ? "" : " is not HTTPS; phones need HTTPS for the microphone"}`,
    );
  else line("warn", "No publicUrl: only this machine can use Hark");
  line(
    true,
    `${credentials.devices.length} paired device${credentials.devices.length === 1 ? "" : "s"}`,
  );
  return ok;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case "login":
      return commandLogin(rest);
    case "serve":
      return commandServe(rest);
    case "pair":
      return commandPair();
    case "devices":
      return commandDevices();
    case "revoke":
      return commandRevoke(rest);
    case "doctor":
      if (!(await commandDoctor())) process.exitCode = 1;
      return;
    case "--version":
    case "-v":
      console.log(VERSION);
      return;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;
    default:
      console.error(`Unknown command: ${command}\n`);
      console.log(HELP);
      process.exitCode = 2;
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exit(1);
});
