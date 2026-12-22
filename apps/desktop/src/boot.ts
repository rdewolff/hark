import type { BootState } from "@hark/core/desktop";
import {
  createStaticApp,
  GatewayBlockedError,
  loadConfig,
  log,
  parseListen,
  readLock,
  type Run,
  type RunningGateway,
  type Sealer,
  startGateway,
} from "@hark/gateway/lib";

/** What the scheme handler calls: the running gateway's app, or the static one while blocked. */
export interface FetchTarget {
  fetch(request: Request, env?: unknown): Response | Promise<Response>;
}

export interface BootOptions {
  home: string;
  env: NodeJS.ProcessEnv;
  /** True when the home is the default `~/.hark`, the folder the README's LaunchAgent serves. */
  defaultHome: boolean;
  sealer: Sealer | undefined;
  webRoot: string;
  run: Run;
  platform: NodeJS.Platform;
  /** Overrides of `config.json`, for `--self-test`. */
  override?: { listen?: string };
  fetchImpl?: typeof fetch;
}

import { remoteClient } from "./remote.ts";

const LAUNCH_AGENT = "dev.hark.gateway";

/**
 * The gateway's life inside the app: start, blocked, retry, replace another gateway, restart in
 * place after a crash, stop.
 */
export class Boot {
  state: BootState = { state: "blocked", reason: "crashed", message: "Starting…" };
  running: RunningGateway | undefined;
  remote: ReturnType<typeof remoteClient>;
  private readonly staticApp: FetchTarget;
  private readonly listeners = new Set<(state: BootState) => void>();
  private lastCrashAt = 0;
  private starting: Promise<BootState> | undefined;
  private readonly options: BootOptions;

  constructor(options: BootOptions) {
    this.options = options;
    this.staticApp = createStaticApp(options.webRoot);
  }

  /** The app the scheme handler forwards to. */
  app(): FetchTarget {
    return this.remote ?? this.running?.app ?? this.staticApp;
  }

  onChange(listener: (state: BootState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(state: BootState): BootState {
    this.state = state;
    for (const listener of this.listeners) listener(state);
    return state;
  }

  start(): Promise<BootState> {
    this.starting ??= this.startOnce().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startOnce(): Promise<BootState> {
    if (this.running) return this.state;
    const { home, env, sealer, webRoot, run, platform } = this.options;
    try {
      this.remote ??= remoteClient(home, sealer, this.staticApp);
      if (this.remote) {
        await this.remote.start();
        return this.set({ state: "running", remoteOrigin: this.remote.origin });
      }
      this.running = await startGateway({
        home,
        env,
        host: "app",
        requireListen: false,
        webRoot,
        run,
        platform,
        ...(sealer ? { sealer } : {}),
        ...(this.options.override ? { override: this.options.override } : {}),
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
      });
      log.info(`Hark gateway running for ${home} (${this.running.listen().address})`);
      return this.set({ state: "running" });
    } catch (error) {
      if (error instanceof GatewayBlockedError) {
        const blocked = error.blocked;
        if (blocked.reason === "invalid_file")
          return this.set({
            state: "blocked",
            reason: "invalid_file",
            file: blocked.file,
            message: blocked.message,
          });
        const stop = await this.stopPlan(blocked.other.pid);
        log.warn(`Another gateway holds ${home}: ${error.message}`);
        return this.set({
          state: "blocked",
          reason: "other_gateway",
          other: blocked.other,
          canStop: stop !== null,
          stopCommand: stop?.command ?? null,
        });
      }
      log.error(`The gateway did not start: ${(error as Error).stack ?? error}`);
      return this.set({ state: "blocked", reason: "crashed", message: (error as Error).message });
    }
  }

  /**
   * How the other gateway would be stopped. The README's LaunchAgent comes first, because launchd
   * restarts a process that is only killed. It serves the default folder only.
   */
  private async stopPlan(
    pid: number | null,
  ): Promise<{ command: string; run: () => Promise<void> } | null> {
    const { platform, defaultHome, run } = this.options;
    if (platform === "darwin" && defaultHome && typeof process.getuid === "function") {
      const service = `gui/${process.getuid()}/${LAUNCH_AGENT}`;
      const printed = await run("/bin/launchctl", ["print", service], { timeoutMs: 5_000 }).catch(
        () => null,
      );
      if (printed?.code === 0)
        return {
          command: `launchctl bootout ${service} && launchctl disable ${service}`,
          run: async () => {
            await run("/bin/launchctl", ["bootout", service], { timeoutMs: 10_000 });
            await run("/bin/launchctl", ["disable", service], { timeoutMs: 10_000 });
          },
        };
    }
    if (pid)
      return {
        command: `kill ${pid}`,
        run: async () => {
          // Only while it still holds the lock: the blocked screen may be old, and by now the
          // pid could belong to an unrelated program.
          if (readLock(this.options.home)?.pid === pid) process.kill(pid, "SIGTERM");
        },
      };
    return null;
  }

  retry(): Promise<BootState> {
    return this.start();
  }

  /** Stops the other gateway (the exact command was shown first), waits for it, and boots. */
  async replaceOther(): Promise<BootState> {
    const state = this.state;
    if (state.state !== "blocked" || state.reason !== "other_gateway" || !state.canStop)
      return this.start();
    const plan = await this.stopPlan(state.other.pid);
    if (!plan) return this.start();
    log.info(`Stopping the other gateway: ${plan.command}`);
    try {
      await plan.run();
    } catch (error) {
      log.warn(`Could not stop the other gateway: ${(error as Error).message}`);
    }
    await this.waitForRelease(5_000);
    return this.start();
  }

  /** Until the lock clears and nothing answers on the port, or the deadline. */
  private async waitForRelease(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const held = readLock(this.options.home) !== null;
      const answering = await this.portAnswers();
      if (!held && !answering) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  private async portAnswers(): Promise<boolean> {
    try {
      const { host, port } = parseListen(loadConfig(this.options.home).listen);
      if (!port) return false;
      const target = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      await fetch(`http://${target.includes(":") ? `[${target}]` : target}:${port}/v1/health`, {
        signal: AbortSignal.timeout(300),
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * An error reached the process handlers: the gateway shares the process with the tray, so it is
   * restarted in place. A second one within a minute blocks with the message.
   */
  async crashed(error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    log.error(`Uncaught: ${error instanceof Error ? (error.stack ?? message) : message}`);
    const again = Date.now() - this.lastCrashAt < 60_000;
    this.lastCrashAt = Date.now();
    await this.stopGateway();
    if (again) {
      this.set({ state: "blocked", reason: "crashed", message });
      return;
    }
    await this.start();
  }

  private async stopGateway(): Promise<void> {
    const running = this.running;
    this.running = undefined;
    await running?.stop().catch((error: unknown) => log.warn(`stop: ${String(error)}`));
  }

  /** Ends the call, flushes state, closes the listener, releases the lock. */
  async stop(): Promise<void> {
    await this.stopGateway();
  }
}
