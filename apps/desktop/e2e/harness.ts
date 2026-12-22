/**
 * Drives the unpackaged app with Playwright. Every run gets a temporary HARK_HOME and T3 home, a
 * free port, the fakes of OpenAI and T3 Code, Chromium's fake microphone (HARK_E2E=1) and no
 * sealer: nothing touches the real ~/.hark, ~/.t3, port 3774 or the keychain.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron, type ElectronApplication, type Page } from "playwright-core";

import {
  type FakeOpenAI,
  type FakeT3,
  fakeT3Home,
  startFakeOpenAI,
  startFakeT3,
  textResult,
  TOKEN,
} from "../../gateway/test/fakes.ts";

export { type FakeOpenAI, type FakeT3, startFakeOpenAI, startFakeT3, textResult, TOKEN };

// No trailing separator: on Windows `"C:\app\"` would escape its own closing quote.
const appDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
const electronPath = createRequire(import.meta.url)("electron") as unknown as string;

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const SENSITIVE = new Set([
  "HARK_HOME",
  "T3CODE_HOME",
  "T3CODE_CLI_PATH",
  "OPENAI_API_KEY",
  "ELECTRON_RUN_AS_NODE",
  "HARK_LOG",
  "HARK_TAILSCALE",
]);

export interface HomeOptions {
  openai: FakeOpenAI;
  t3: FakeT3;
  /** Store the T3 sign-in and the key in the vault (sealed with the tests' fake sealer). */
  signedIn?: boolean;
  openaiKey?: boolean;
  /** The command line's own copy of both secrets, in credentials.json. */
  cliCopy?: boolean;
  setupCompleted?: boolean;
  showInDock?: boolean;
  /** Extra config.json keys. */
  config?: Record<string, unknown>;
  /** T3 Code's server-runtime.json: present (default), or absent for a stopped T3 Code. */
  t3Running?: boolean;
  /** A fake `t3` command that mints codes the fake T3 accepts. */
  t3Cli?: boolean;
}

export interface PreparedHome {
  dir: string;
  home: string;
  t3Home: string;
  port: number;
  env: Record<string, string>;
}

/** A Hark home ready for a run, and the environment that points the app at it. */
export async function prepareHome(options: HomeOptions): Promise<PreparedHome> {
  const dir = mkdtempSync(join(tmpdir(), "hark-e2e-"));
  const home = join(dir, "hark");
  const port = await freePort();
  const t3Home = fakeT3Home(dir, options.t3Running === false ? {} : { origin: options.t3.origin });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify(
      { listen: `127.0.0.1:${port}`, live: { baseUrl: options.openai.baseUrl }, ...options.config },
      null,
      2,
    ),
  );
  const grant = {
    origin: options.t3.origin,
    accessToken: TOKEN,
    expiresAt: new Date(Date.now() + 25 * 86_400_000).toISOString(),
    clientId: "e2e",
    access: "auto",
  };
  const seal = (plain: string) => `sealed:${Buffer.from(plain).toString("base64")}`;
  writeFileSync(
    join(home, "vault.json"),
    JSON.stringify({
      version: 1,
      openaiApiKey: (options.openaiKey ?? true) ? seal("sk-test") : null,
      t3: (options.signedIn ?? true) ? { ...grant, accessToken: seal(grant.accessToken) } : null,
    }),
  );
  writeFileSync(
    join(home, "credentials.json"),
    JSON.stringify(
      {
        devices: [],
        pairing: [],
        ...(options.cliCopy ? { openaiApiKey: "sk-test", t3: grant } : {}),
      },
      null,
      2,
    ),
  );
  // Shortcuts start off, so a test run never takes the real ones.
  writeFileSync(
    join(home, "desktop.json"),
    JSON.stringify({
      version: 1,
      setupCompleted: options.setupCompleted ?? true,
      launchAtLogin: false,
      showInDock: options.showInDock ?? false,
      shortcuts: { call: null, mute: null },
    }),
  );
  // The system's environment (Windows needs SystemRoot, TEMP, APPDATA…), without anything that
  // could point the app at real data, then the test's own folders.
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined && !SENSITIVE.has(key.toUpperCase())) inherited[key] = value;
  const env: Record<string, string> = {
    ...inherited,
    HARK_HOME: home,
    T3CODE_HOME: t3Home,
    HARK_E2E: "1",
    // Never this machine's Tailscale: its state is only read in person.
    HARK_TAILSCALE: "none",
    // macOS: a home of its own, so nothing under the real ~ (a `t3` in ~/.local/bin) is found.
    // Windows keeps its profile (Chromium needs it), and PATH stays as inherited: Windows names it
    // `Path`, and a second spelling would collide in the environment block.
    ...(process.platform === "win32" ? {} : { HOME: dir }),
  };
  if (options.t3Cli) env.T3CODE_CLI_PATH = fakeT3Script(dir, options.t3);
  return { dir, home, t3Home, port, env };
}

/**
 * A `t3` the app really runs: it asks the fake T3 Code for a code over HTTP, so the code it prints
 * is one the fake accepts. A shell script, or a .cmd on Windows.
 */
function fakeT3Script(dir: string, t3: FakeT3): string {
  const node = process.execPath;
  const helper = join(dir, "fake-t3.mjs");
  writeFileSync(
    helper,
    `const args = process.argv.slice(2).join(" ");
if (/auth pairing create/.test(args)) {
  const response = await fetch(${JSON.stringify(`${t3.origin}/test/pairing-code`)}, { method: "POST" });
  process.stdout.write(await response.text());
} else if (!/auth pairing revoke/.test(args)) {
  process.stderr.write("unknown command\\n");
  process.exit(127);
}
`,
  );
  if (process.platform === "win32") {
    const cmd = join(dir, "t3.cmd");
    writeFileSync(cmd, `@echo off\r\n"${node}" "${helper}" %*\r\n`);
    return cmd;
  }
  const script = join(dir, "t3");
  writeFileSync(script, `#!/bin/sh\nexec "${node}" "${helper}" "$@"\n`);
  chmodSync(script, 0o755);
  return script;
}

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  close(): Promise<void>;
}

/** Launches the built app (pnpm build first) on a prepared home; the window stays hidden. */
export async function launch(prepared: PreparedHome, args: string[] = []): Promise<LaunchedApp> {
  const app = await _electron.launch({
    executablePath: electronPath,
    args: [appDir, "--hidden", ...args],
    env: prepared.env,
    timeout: 60_000,
  });
  const page = await app.firstWindow();
  return {
    app,
    page,
    close: async () => {
      await app.close().catch(() => {});
    },
  };
}

/** A process that stays alive until killed: stands in for another gateway holding the lock. */
export function holder(): ChildProcess {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
}

/** Writes a fresh gateway.lock held by `pid`. */
export function holdLock(home: string, pid: number, host: "app" | "cli" = "cli"): void {
  writeFileSync(
    join(home, "gateway.lock"),
    JSON.stringify({
      pid,
      host,
      version: "0.2.0",
      listen: "127.0.0.1:0",
      instance: "other",
      startedAt: new Date().toISOString(),
    }),
  );
}
