import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import QRCode from "qrcode";

import { createPairingCode, formatCode, revokeDevice } from "./devices.ts";
import { log } from "./log.ts";
import { cliContext, parseListen, runDoctor, startGateway } from "./service.ts";
import { CredentialStore, GatewayBlockedError, harkHome, loadConfig, VERSION } from "./state.ts";
import { createLocalSignInCode, type LocalSignInCode } from "./local-t3.ts";
import { ACCESS_LEVELS, type AccessLevel, login, revokeToken, type T3Grant } from "./t3.ts";
import { defaultRun, locateT3, selectTarget } from "./t3-locate.ts";

/** Two origins name the same server (`localhost` is `127.0.0.1`). */
function sameOrigin(a: string | null, b: string): boolean {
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
              --force             Store a sign-in for the command line even when the Hark app
                                  keeps its own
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
      force: { type: "boolean" },
    },
  });
  const config = loadConfig();
  const store = new CredentialStore();
  const vault = store.readVault();
  if (vault?.t3 && !values.force) {
    console.error(
      `The Hark app keeps the T3 Code sign-in for ${harkHome()} and renews it by itself. Reconnect from Hark's Settings.`,
    );
    console.error(
      "To store a separate, unencrypted sign-in for the command line anyway, run `hark login --force`.",
    );
    process.exitCode = 1;
    return;
  }
  const targets = await locateT3({
    env: process.env,
    platform: process.platform,
    config,
    run: defaultRun,
  });
  const selected = selectTarget(targets, config.t3Target);
  const found = values.origin ?? config.t3Origin ?? (selected?.running ? selected.origin : null);
  if (!found)
    throw new Error(
      "No running T3 Code server found. Start T3 Code, or pass --origin http://host:port.",
    );
  const origin = found.replace(/\/$/, "");
  let access = values.access as AccessLevel | undefined;
  if (access && !ACCESS_LEVELS.includes(access))
    throw new Error(`--access must be one of ${ACCESS_LEVELS.join(", ")}`);

  console.log(`Connecting Hark to T3 Code at ${origin}.`);
  let code = values.code;
  let local: LocalSignInCode | undefined;
  const cli =
    code || values.browser || !selected?.running || !sameOrigin(selected.origin, origin)
      ? null
      : selected.cli;
  if (cli && selected) {
    try {
      local = await createLocalSignInCode(cli, defaultRun, {
        env: process.env,
        home: selected.home,
      });
      code = local.code;
      console.log("T3 Code runs on this computer, so no browser or code is needed.");
    } catch (error) {
      console.log(`Could not get a sign-in code from ${cli.file}: ${(error as Error).message}`);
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
  const previous = store.read().t3;
  store.update((current) => ({ ...current, t3: grant }));
  if (previous && previous.accessToken !== grant.accessToken)
    await revokeToken(previous.origin, previous.accessToken);
  const days = Math.round((Date.parse(grant.expiresAt) - Date.now()) / 86_400_000);
  console.log(
    `Connected${grant.access ? ` with ${ACCESS_NAMES[grant.access] ?? grant.access}` : ""}. The sign-in lasts ${days} days; run \`hark login\` again before it ends.`,
  );

  if (!process.env.OPENAI_API_KEY && !store.read().openaiApiKey && !vault?.openaiApiKey) {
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

function blockedMessage(error: GatewayBlockedError, listen: string): string {
  const blocked = error.blocked;
  if (blocked.reason === "invalid_file") return `${blocked.file} is invalid:\n${blocked.message}`;
  const { pid, host, version } = blocked.other;
  if (host === "app" && pid)
    return `The Hark app is already running the gateway for ${harkHome()} (pid ${pid}). Quit Hark first.`;
  if (pid)
    return `\`hark serve\` is already running for ${harkHome()} (pid ${pid}). Stop it first.`;
  return `A Hark gateway${version ? ` (version ${version})` : ""} is already answering on ${listen}. Stop it first.`;
}

async function commandServe(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: { listen: { type: "string" }, "no-history": { type: "boolean" } },
  });
  const loaded = loadConfig();
  const listen = values.listen ?? loaded.listen;
  const { host } = parseListen(listen);

  const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
  if (!loopback) {
    log.warn(
      `Listening on ${host} over plain HTTP. Anyone who can reach it needs only a device token; prefer 127.0.0.1 behind \`tailscale serve\` (HTTPS).`,
    );
  }

  const credentials = new CredentialStore().read();
  if (!credentials.t3) log.warn("Not signed in to T3 Code yet. Run `hark login`.");
  if (!process.env.OPENAI_API_KEY && !credentials.openaiApiKey)
    log.warn("No OpenAI API key. Set OPENAI_API_KEY or run `hark login`.");
  const root = webRoot();
  if (!root) log.warn("The web app is not built; only the API is served.");

  let running;
  try {
    running = await startGateway({
      host: "cli",
      requireListen: true,
      ...(root ? { webRoot: root } : {}),
      override: { listen, ...(values["no-history"] ? { history: false } : {}) },
    });
  } catch (error) {
    if (error instanceof GatewayBlockedError) throw new Error(blockedMessage(error, listen));
    throw error;
  }
  const { port } = parseListen(running.listen().address);
  const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  log.info(`Hark ${VERSION} listening on ${url}`);
  if (loaded.publicUrl) log.info(`Public address: ${loaded.publicUrl}`);
  log.info("Pair a device with `hark pair`.");

  let stopping = false;
  const stop = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    log.info("Stopping…");
    await running.stop();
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
  const result = await runDoctor({ ...cliContext(), webBuilt: webRoot() !== undefined });
  for (const check of result.checks)
    console.log(
      `${check.level === "pass" ? "✓" : check.level === "warn" ? "!" : "✗"} ${check.text}`,
    );
  return result.ok;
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
