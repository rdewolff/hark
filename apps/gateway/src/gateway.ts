import { BASE_PROMPT_LIMIT } from "@hark/core/wire";
import { createHash, randomBytes } from "node:crypto";
import type {
  GatewayHost,
  GatewaySnapshot,
  NoticeCode,
  RelayCallResult,
  ThreadFocus,
  TurnResult,
} from "@hark/core/wire";

import { describeNotice } from "@hark/core/messages";

import { answer, beforeDeadline, turnInput } from "./brain.ts";
import { APPEND_CHARS, CallSession, type CallDeps, type LiveInputMessage } from "./call.ts";
import { describeFocus, enteredResult, leftResult } from "./focus.ts";
import { Hub } from "./hub.ts";
import { type LiveEndpoint, LiveError, safetyIdentifier } from "./live.ts";
import { log } from "./log.ts";
import { Milestones, type ThreadNews } from "./milestones.ts";
import { OpenAIError, speechVoice, synthesize, transcribe } from "./openai.ts";
import { ENTERED_THREAD, LEFT_THREAD } from "./prompts.ts";
import { MAX_CHUNKS_AHEAD, RELAY_AUDIO, type RELAY_TIMING } from "./relay.ts";
import {
  configPath,
  parseConfig,
  readConfigFile,
  writeFileAtomic,
  type Config,
  CredentialStore,
  type Device,
  type Sealer,
  harkHome,
  StateStore,
  VERSION,
} from "./state.ts";
import { type HarkContext, signIn } from "./service.ts";
import { type AccessLevel, T3AuthError, T3Client, T3RpcError, T3UnreachableError } from "./t3.ts";
import {
  defaultRun,
  locateT3,
  resolveT3Origin,
  type Run,
  signedInLocally,
  type T3Target,
} from "./t3-locate.ts";
import {
  lastAssistantText,
  speakable,
  Threads,
  type ThreadShell,
  threadStatus,
} from "./threads.ts";
import {
  voiceTools,
  backendTools,
  threadTools,
  toolPolicy,
  ToolRunner,
  truncate,
  TurnGate,
} from "./tools.ts";
import type { McpTool } from "./t3.ts";

export type GatewayErrorCode =
  | "openai_auth"
  | "openai_quota"
  | "live_rejected"
  | "t3_unreachable"
  | "t3_auth_expired"
  | "no_speech"
  | "turn_failed"
  | "move_failed"
  | "unauthorized"
  | "not_found"
  | "call_ending"
  | "bad_request"
  | "network"
  | "keychain_failed"
  | "no_public_url"
  | "openai_key_rejected"
  | "openai_model_unavailable"
  | "t3_not_installed"
  | "t3_not_running"
  | "t3_too_old"
  | "t3_cli_missing"
  | "t3_cli_failed"
  | "t3_wrong_code_kind"
  | "t3_refused"
  | "tailscale_permission_denied"
  | "tailscale_not_logged_in"
  | "tailscale_failed";

export type GatewayErrorStatus = 400 | 401 | 404 | 409 | 422 | 500 | 502 | 503;

export class GatewayError extends Error {
  override readonly name = "GatewayError";
  readonly code: GatewayErrorCode;
  readonly status: GatewayErrorStatus;
  constructor(code: GatewayErrorCode, message: string, status: GatewayErrorStatus = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface GatewayOptions {
  config: Config;
  /** Who runs the gateway: `hark serve` ("cli", the default) or the desktop app ("app"). */
  host?: GatewayHost;
  /** Seals the secrets into vault.json (the desktop app). */
  sealer?: Sealer;
  /** A stored OpenAI key wins over `OPENAI_API_KEY` (the app); the CLI prefers the variable. */
  preferStoredKey?: boolean;
  /** Fixed by `startGateway`, which writes it into the lock before the gateway exists. */
  instance?: string;
  /** Runs `t3` and `wsl.exe` for locating T3 Code and renewing the sign-in; tests pass a fake. */
  run?: Run;
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  persist?: boolean;
  fetchImpl?: typeof fetch;
  /** Test hook: replaces call timings. */
  callTiming?: CallDeps["timing"];
  /** Test hook: replaces turn timings. */
  turnTiming?: Partial<typeof TURN_TIMING>;
  /** Test hook: replaces relay call timings. */
  relayTiming?: Partial<typeof RELAY_TIMING>;
}

export type { GatewaySnapshot } from "@hark/core/wire";

/**
 * A turn's request: typed text, or one recorded utterance with its content type. `answers` is the
 * `turnId` of the reply the user is answering, when the client says so.
 */
export type TurnRequest = (
  | { text: string }
  | { audio: { bytes: Uint8Array; contentType: string } }
) & { speak: boolean; answers?: string };

/**
 * A turn answers within about 40 seconds: the transcription and the model share the first 32, and
 * the spoken reply gets what it needs after that.
 */
export const TURN_TIMING = {
  transcribeMs: 15_000,
  answerMs: 32_000,
  speechMs: 8_000,
  /** How long the reply waits for a new thread's card to get its title from T3. */
  cardsMs: 2_000,
};

/** How much of a thread's last message is said and shown when the call enters it. */
const LAST_MESSAGE_CHARS = 600;
/** How long entering a thread waits for its second read. */
const REREAD_MS = 2_000;
/** What other threads reported meanwhile, shared between them when the user leaves a thread. */
const HELD_CHARS = 1_400;
const SEED_TURNS = 20;
const SEED_SUMMARY_CHARS = 1_500;
const EXPIRY_WARNING_MS = 7 * 86_400_000;
const RENEW_EVERY_MS = 6 * 3_600_000;
/** How long a located T3 Code origin is trusted before looking again. */
const LOCATE_TTL_MS = 30_000;

/** The desktop app's own window, which needs no pairing. Not stored, and cannot be revoked. */
export const LOCAL_DEVICE: Device = {
  id: "local",
  name: "This computer",
  tokenSha256: "",
  createdAt: new Date(0).toISOString(),
  lastSeenAt: null,
};

/** Everything `hark serve` holds: credentials, state, the milestone follower, and at most one call. */
export class Gateway {
  readonly hub = new Hub();
  readonly store: StateStore;
  readonly credentials: CredentialStore;
  readonly threads: Threads;
  readonly milestones: Milestones;
  private call: CallSession | undefined;
  /** The device that started the open call; its revocation ends the call. */
  private callDevice: string | undefined;
  /** The thread the open call is inside, with the last thing it said. */
  private inside: { threadId: string; message: string | null } | undefined;
  /** Entering and leaving threads runs one at a time, so the last request is where the call ends. */
  private moves: Promise<unknown> = Promise.resolve();
  /** Call setups run one at a time, so two quick taps cannot leave a call running unseen. */
  private setup: Promise<unknown> = Promise.resolve();
  /** Turns run one at a time, so each sees the conversation and the confirm gates in order. */
  private turns: Promise<unknown> = Promise.resolve();
  /** Each device's confirm gate for turns: in memory only, so a restart asks again. */
  private readonly turnGates = new Map<string, TurnGate>();
  private revocationTimer: ReturnType<typeof setInterval> | undefined;
  private renewalTimer: ReturnType<typeof setInterval> | undefined;
  private located: { targets: T3Target[]; at: number } | undefined;
  private locating: Promise<T3Target[]> | undefined;
  private renewing: Promise<void> | undefined;
  private client: { key: string; client: T3Client } | undefined;
  private authNoticeAt = 0;
  private readonly env: NodeJS.ProcessEnv;
  readonly options: GatewayOptions;
  readonly host: GatewayHost;
  readonly home: string;
  /** A random id, also in `GET /v1/health`: answers "is the gateway at this address me?". */
  readonly instance: string;

  constructor(options: GatewayOptions) {
    this.options = options;
    this.host = options.host ?? "cli";
    this.instance = options.instance ?? randomBytes(8).toString("hex");
    const home = options.home ?? harkHome(options.env);
    this.env = options.env ?? process.env;
    this.store = new StateStore(home, { persist: options.persist ?? true });
    this.home = home;
    this.credentials = new CredentialStore(home, options.sealer);
    this.threads = new Threads(this.store, this.hub, () => this.t3());
    this.milestones = new Milestones({
      store: this.store,
      threads: this.threads,
      t3: () => this.t3(),
      announce: () => this.config.announce,
      deliver: (text, news) => this.deliver(text, news),
      onAuthExpired: () => this.authExpired(),
    });
    this.hub.subscribe((event) => {
      if (event.type === "threads") {
        this.call?.recheckStandby();
        if (this.inside) this.emitFocus();
      }
      // A relay client reads these on its call's stream, with no second connection.
      if (event.type === "tool" || event.type === "notice") this.call?.relayHub(event);
    });
  }

  get config(): Config {
    return this.options.config;
  }

  /** Takes a new config. A call already open keeps the settings it started with. */
  setConfig(next: Config): void {
    this.options.config = next;
    this.client = undefined;
  }

  /** The OpenAI key calls use, and where it comes from. */
  openaiKeySource(): { key: string; source: "app" | "file" | "env" } | null {
    const stored = this.safeCredentials()?.openaiApiKey ?? null;
    const storedSource = this.credentials.sealer ? "app" : "file";
    const env = this.env.OPENAI_API_KEY || null;
    if (this.options.preferStoredKey) {
      if (stored) return { key: stored, source: storedSource };
      if (env) return { key: env, source: "env" };
      return null;
    }
    if (env) return { key: env, source: "env" };
    if (stored) return { key: stored, source: storedSource };
    return null;
  }

  /** The T3 client for the current credentials; rebuilt after `hark login` writes new ones. */
  t3(): T3Client {
    const grant = this.credentials.read().t3;
    if (!grant) throw new T3AuthError("Hark is not signed in to T3 Code. Run `hark login`.");
    if (Date.parse(grant.expiresAt) <= Date.now())
      throw new T3AuthError("The T3 Code sign-in expired. Run `hark login`.");
    const origin = this.t3Origin();
    if (!origin)
      throw new T3UnreachableError("No T3 Code server found. Start T3 Code or set t3Origin.");
    const key = `${origin} ${grant.accessToken}`;
    if (this.client?.key !== key) {
      this.client = {
        key,
        client: new T3Client(origin, grant.accessToken, this.dropOnFailure()),
      };
    }
    return this.client.client;
  }

  /** A fetch that forgets the located origin when T3 Code stops answering there. */
  private dropOnFailure(): typeof fetch {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    return (input, init) =>
      fetchImpl(input, init).catch((error: unknown) => {
        const name = (error as Error).name;
        if (name !== "AbortError" && name !== "TimeoutError") this.located = undefined;
        throw error;
      });
  }

  /**
   * T3 Code's origin, resolved live (`resolveT3Origin`): `config.t3Origin`; for a sign-in made on
   * this computer, the selected running target, so a T3 Code that moved port or a WSL address that
   * changed is found; else the origin stored with the grant.
   */
  t3Origin(): string | null {
    if (this.config.t3Origin) return this.config.t3Origin;
    if (!this.located || Date.now() - this.located.at > LOCATE_TTL_MS) void this.targets();
    return resolveT3Origin({
      configured: null,
      grantOrigin: this.safeCredentials()?.t3?.origin ?? null,
      targets: this.located?.targets ?? null,
      t3Target: this.config.t3Target,
    });
  }

  /** Every T3 Code Hark could control, located at most every `maxAgeMs`. */
  targets(maxAgeMs = LOCATE_TTL_MS): Promise<T3Target[]> {
    if (this.located && Date.now() - this.located.at < maxAgeMs)
      return Promise.resolve(this.located.targets);
    this.locating ??= locateT3({
      env: this.env,
      platform: this.options.platform ?? process.platform,
      config: this.config,
      run: this.run,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    })
      .then((targets) => {
        this.located = { targets, at: Date.now() };
        return targets;
      })
      .finally(() => {
        this.locating = undefined;
      });
    return this.locating;
  }

  get run(): Run {
    return this.options.run ?? defaultRun;
  }

  /** What `signIn` and the doctor work on: this gateway's files and runner. */
  context(): HarkContext {
    return {
      home: this.home,
      env: this.env,
      config: this.config,
      credentials: this.credentials,
      run: this.run,
      platform: this.options.platform ?? process.platform,
      ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
    };
  }

  /** Signs in again (`signIn`), and takes the target it chose. */
  async signIn(request: { access: AccessLevel; target?: string; code?: string }) {
    const result = await signIn({ ...this.context(), targets: await this.targets(2_000) }, request);
    if (result.t3Target !== this.config.t3Target)
      this.setConfig({ ...this.config, t3Target: result.t3Target });
    this.located = undefined;
    return result;
  }

  start(): void {
    this.milestones.start();
    this.revocationTimer = setInterval(() => this.endRevokedCall(), 15_000);
    this.revocationTimer.unref();
    this.renewalTimer = setInterval(() => void this.renew(), RENEW_EVERY_MS);
    this.renewalTimer.unref();
    void this.renew();
    this.checkUnreadable();
  }

  /**
   * Renews the T3 Code sign-in when it has an access level, ends within 7 days, renewal is on,
   * and the selected T3 Code runs with a `t3` command. Silent on success; on failure the expiry
   * warning, worded for the reader, and another try in 6 hours.
   */
  renew(): Promise<void> {
    this.renewing ??= this.renewOnce().finally(() => {
      this.renewing = undefined;
    });
    return this.renewing;
  }

  /**
   * Whether the sign-in is renewed without the user: only one made with a T3 Code on this
   * computer, whose `t3` command can issue the next one.
   */
  renews(): boolean {
    const grant = this.safeCredentials()?.t3;
    return Boolean(
      this.config.t3AutoRenew &&
      grant?.access &&
      !this.config.t3Origin &&
      signedInLocally(grant.origin, this.config.t3Target),
    );
  }

  private async renewOnce(): Promise<void> {
    const grant = this.safeCredentials()?.t3;
    if (!grant) return;
    const left = Date.parse(grant.expiresAt) - Date.now();
    if (left >= EXPIRY_WARNING_MS) return;
    if (!this.renews()) {
      this.checkExpiry();
      return;
    }
    try {
      // With the T3 Code the sign-in was made with, never another one that happens to run.
      await this.signIn({
        access: grant.access as AccessLevel,
        target: this.config.t3Target ?? "native",
      });
      log.info("Renewed the T3 Code sign-in.");
    } catch (error) {
      log.warn(`Could not renew the T3 Code sign-in: ${(error as Error).message}`);
      const days = Math.max(1, Math.round(left / 86_400_000));
      this.notice(
        "warning",
        "t3_renewal_failed",
        left > 0
          ? `The T3 Code sign-in expires in ${days} day${days === 1 ? "" : "s"}. Run \`hark login\` on the host to renew it.`
          : "T3 Code sign-in expired. Run `hark login` on the host.",
      );
    }
  }

  /** A sealed secret that no longer opens (keychain entry deleted): say so; setup asks again. */
  private checkUnreadable(): void {
    let unreadable: string[] = [];
    try {
      unreadable = this.credentials.unreadable();
    } catch {
      return;
    }
    if (unreadable.includes("openaiApiKey"))
      this.notice(
        "warning",
        "secret_unreadable",
        "Hark could not read its saved OpenAI key from the system keychain. Enter it again.",
      );
    if (unreadable.includes("t3"))
      this.notice(
        "warning",
        "secret_unreadable",
        "Hark could not read its saved T3 Code connection from the system keychain. Connect again.",
      );
  }

  async stop(): Promise<void> {
    this.milestones.stop();
    clearInterval(this.revocationTimer);
    clearInterval(this.renewalTimer);
    await this.call?.close("shutdown");
    this.store.flush();
  }

  private checkExpiry(): void {
    const grant = this.credentials.read().t3;
    if (!grant) return;
    const left = Date.parse(grant.expiresAt) - Date.now();
    if (left > 0 && left < EXPIRY_WARNING_MS) {
      const days = Math.max(1, Math.round(left / 86_400_000));
      const text = `The T3 Code sign-in expires in ${days} day${days === 1 ? "" : "s"}. Run \`hark login\` on the host to renew it.`;
      log.warn(text);
      this.notice("warning", "t3_expiring", text);
    }
  }

  private authExpired(): void {
    if (Date.now() - this.authNoticeAt < 60_000) return;
    this.authNoticeAt = Date.now();
    this.notice(
      "error",
      "t3_auth_expired",
      "T3 Code sign-in expired. Run `hark login` on the host.",
    );
  }

  /**
   * Broadcasts a notice with a code, so each client can word it for its reader. The text is for
   * clients that do not know the code: today's under `hark serve`, the remote wording in the app.
   */
  notice(level: "info" | "warning" | "error", code: NoticeCode, cliText: string): void {
    const text = this.host === "cli" ? cliText : describeNotice(code, "app-remote", cliText);
    this.hub.emit({ type: "notice", level, text, code });
  }

  private openaiKey(): string {
    const key = this.openaiKeySource()?.key;
    if (!key)
      throw new GatewayError(
        "openai_auth",
        "No OpenAI API key. Set OPENAI_API_KEY or run `hark login`.",
        503,
      );
    return key;
  }

  /**
   * Says it in the open call, or keeps it for the next one. Inside a thread, only what that thread
   * reports is said; the rest is kept until the user leaves it (`leaveThread`).
   */
  deliver(text: string, news?: ThreadNews): void {
    const call = this.call;
    if (call?.isOpen && call.state !== "connecting" && call.state !== "closing") {
      if (!this.inside) {
        call.announce(text);
        return;
      }
      if (news?.threadId === this.inside.threadId) {
        call.announce(news.said, text);
        if (news.message) {
          this.inside.message = news.message;
          this.emitFocus();
        }
        return;
      }
    }
    this.store.state.inbox.push({ at: new Date().toISOString(), text });
    this.store.save();
    this.hub.emit({ type: "inbox", inbox: this.store.state.inbox });
  }

  private safeCredentials(): ReturnType<CredentialStore["read"]> | null {
    try {
      return this.credentials.read();
    } catch {
      return null;
    }
  }

  snapshot(): GatewaySnapshot {
    const grant = this.safeCredentials()?.t3 ?? null;
    const today = new Date().toDateString();
    const seconds = this.store.state.usage
      .filter((entry) => new Date(entry.startedAt).toDateString() === today)
      .reduce((sum, entry) => sum + entry.seconds, 0);
    return {
      version: VERSION,
      host: this.host,
      environment: {
        origin: this.t3Origin(),
        signedIn: grant !== null && Date.parse(grant.expiresAt) > Date.now(),
        expiresAt: grant?.expiresAt ?? null,
        access: grant?.access ?? null,
      },
      voiceConfigured: this.openaiKeySource() !== null,
      call: this.call?.isOpen
        ? { callId: this.call.callId, state: this.call.state, startedAt: this.call.startedAt }
        : null,
      threads: this.threads.list(),
      inbox: this.store.state.inbox,
      focus: this.focus(),
      minutesToday: Math.round((seconds / 60) * 10) / 10,
    };
  }

  /**
   * Projects, the voice's thread cards and the inbox. A call opens by telling the inbox; for a turn
   * all of it is background to the request it answers.
   */
  private async workspaceSummary(purpose: "call" | "turn", deadline?: number): Promise<string> {
    const refreshed = this.threads
      .refreshProjects(true)
      .catch((error) => log.warn(`project list: ${(error as Error).message}`));
    // A turn does not wait past its deadline: the summary then names the projects already known.
    await (deadline === undefined ? refreshed : beforeDeadline(refreshed, deadline));
    const lines: string[] = [];
    if (purpose === "turn")
      lines.push("Background on the user's T3 Code workspace. It is context, not a request.");
    const projects = this.threads.projectNames();
    lines.push(
      projects.length
        ? `Projects in T3 Code: ${projects.join(", ")}.`
        : "T3 Code has no projects yet.",
    );
    const cards = this.threads.list().slice(0, 8);
    if (cards.length) {
      lines.push(
        purpose === "call"
          ? "Threads from earlier voice calls:"
          : "Threads started or messaged by voice:",
      );
      for (const card of cards)
        lines.push(
          `- "${card.title}"${card.project ? ` in ${card.project}` : ""}: ${card.status.replace("_", " ")}`,
        );
    }
    const inbox = this.store.state.inbox;
    if (inbox.length) {
      lines.push(
        purpose === "call"
          ? "While the user was away (tell them first, briefly):"
          : "Reported while the user was away:",
      );
      for (const item of inbox) lines.push(`- ${item.text}`);
    }
    return truncate(lines.join("\n"), SEED_SUMMARY_CHARS);
  }

  /** The text history a new session starts with: workspace summary, then the last turns. */
  private async seedInput(): Promise<LiveInputMessage[]> {
    const messages: LiveInputMessage[] = [
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: await this.workspaceSummary("call") }],
      },
    ];
    if (this.config.history) {
      for (const turn of this.store.state.turns.slice(-SEED_TURNS)) {
        messages.push({
          type: "message",
          role: turn.role,
          content: [
            {
              type: turn.role === "user" ? "input_text" : "output_text",
              text: truncate(turn.text, 600),
            },
          ],
        });
      }
    }
    return messages;
  }

  /** A revoked device loses its call too, not only its next request. */
  endRevokedCall(): void {
    if (!this.call?.isOpen || !this.callDevice || this.callDevice === LOCAL_DEVICE.id) return;
    const device = this.callDevice;
    if (!this.credentials.read().devices.some((d) => d.id === device))
      void this.call.close("revoked");
  }

  /** A WebRTC call from the client's SDP offer: the audio goes client ↔ OpenAI. */
  startCall(sdp: string, deviceId: string): Promise<{ callId: string; sdp: string }> {
    return this.queueSetup(async () => {
      if (!sdp.trim()) throw new GatewayError("bad_request", "An SDP offer is required.", 400);
      let answer = "";
      const call = await this.setUpCall(deviceId, async (deps) => {
        const started = await CallSession.start(deps, sdp);
        answer = started.sdp;
        return started.call;
      });
      return { callId: call.callId, sdp: answer };
    });
  }

  /**
   * A relay call (experimental): its audio passes through the gateway, for a client without
   * WebRTC. Otherwise it is a call like any other, and takes over from one as any other does.
   */
  startRelayCall(deviceId: string): Promise<RelayCallResult> {
    return this.queueSetup(async () => {
      const call = await this.setUpCall(deviceId, (deps) => CallSession.startRelay(deps));
      return { callId: call.callId, audio: RELAY_AUDIO };
    });
  }

  private queueSetup<T>(run: () => Promise<T>): Promise<T> {
    const next = this.setup.then(run);
    this.setup = next.catch(() => undefined);
    return next;
  }

  basePrompt() {
    const base = this.config.instructions.base ?? "";
    return { base, revision: createHash("sha256").update(base).digest("hex").slice(0, 16) };
  }

  saveBasePrompt(input: unknown) {
    const { base, revision } = (input ?? {}) as Record<string, unknown>;
    if (typeof base !== "string" || base.length > BASE_PROMPT_LIMIT || typeof revision !== "string")
      throw new GatewayError(
        "bad_request",
        "Provide the current revision and up to 4000 characters.",
        400,
      );
    if (revision !== this.basePrompt().revision)
      throw new GatewayError(
        "bad_request",
        "The prompt changed. Read it again before saving.",
        409,
      );
    const raw = readConfigFile(this.home);
    const previous = parseConfig(raw).instructions;
    const value = base.trim() || null;
    raw.instructions = { ...(raw.instructions as object), base: value };
    if (previous.base !== this.config.instructions.base)
      throw new GatewayError("bad_request", "The prompt changed on disk. Reload the gateway.", 409);
    writeFileAtomic(configPath(this.home), JSON.stringify(raw, null, 2) + "\n");
    this.setConfig({ ...this.config, instructions: { ...this.config.instructions, base: value } });
    return this.basePrompt();
  }

  private async callTool(tools: McpTool[], name: string, args: Record<string, unknown>) {
    if (!tools.some((tool) => tool.name === name))
      throw new Error("This tool is not available in this session.");
    if (name === "hark_prompt_read") return { structuredContent: this.basePrompt() };
    if (name === "hark_prompt_update") {
      const { revision } = this.saveBasePrompt(args);
      return { structuredContent: { saved: true, revision } };
    }
    return this.t3().callTool(name, args);
  }

  /** T3's tools, or the error a client is given when T3 Code cannot provide them. */
  private async listTools(): Promise<McpTool[]> {
    try {
      if (!this.config.t3Origin) await this.targets();
      return voiceTools(await this.t3().listTools(), this.credentials.read().t3?.access);
    } catch (error) {
      if (error instanceof T3AuthError)
        throw new GatewayError("t3_auth_expired", error.message, 503);
      throw new GatewayError("t3_unreachable", (error as Error).message, 503);
    }
  }

  private async setUpCall(
    deviceId: string,
    create: (deps: CallDeps) => Promise<CallSession>,
  ): Promise<CallSession> {
    const apiKey = this.openaiKey();
    const tools = await this.listTools();
    const policy = toolPolicy(this.config.tools);
    const input = await this.seedInput();
    const key = (item: { at: string; text: string }) => `${item.at} ${item.text}`;
    const seeded = new Set(this.store.state.inbox.map(key));
    const tellInbox = (started: { announce: (text: string) => void }) => {
      // The opening context carried the seeded items; anything that arrived while the call
      // was connecting is said now instead.
      const inbox = this.store.state.inbox;
      if (!inbox.length) return;
      for (const item of inbox) if (!seeded.has(key(item))) started.announce(item.text);
      this.store.state.inbox = [];
      this.store.save();
      this.hub.emit({ type: "inbox", inbox: [] });
    };
    // A relay session starts before `create` returns, and OpenAI can end it at once: the inbox is
    // emptied only once the call is known to be open, or its notes would be lost unheard.
    let accepted = false;
    let startedEarly: { announce: (text: string) => void } | undefined;

    let call: CallSession;
    try {
      call = await create({
        endpoint: { apiKey, baseUrl: this.config.live.baseUrl },
        config: this.config,
        tools: backendTools(tools, policy),
        threadTools: threadTools(tools, policy),
        policy,
        input,
        safetyId: safetyIdentifier(deviceId),
        ...(this.options.fetchImpl ? { fetchImpl: this.options.fetchImpl } : {}),
        ...(this.options.callTiming ? { timing: this.options.callTiming } : {}),
        ...(this.options.relayTiming ? { relayTiming: this.options.relayTiming } : {}),
        callTool: (name, args) => this.callTool(tools, name, args),
        onState: (callId, state, detail) =>
          this.hub.emit({ type: "call", callId, state, ...detail }),
        onStarted: (started) => {
          if (accepted) tellInbox(started);
          else startedEarly = started;
        },
        onTurn: (turn) => {
          if (!this.config.history) return;
          this.store.state.turns.push(turn);
          this.store.save();
        },
        onMove: (moving, threadId) => this.moveByVoice(moving, threadId),
        onThreadRefused: (refused) => {
          const text = "OpenAI refused the settings for talking with one thread.";
          this.hub.emit({ type: "notice", level: "error", text });
          void this.move(refused, null, `${text} The call is back to all threads.`).catch((error) =>
            log.warn(`could not leave the thread: ${(error as Error).message}`),
          );
        },
        onToolActivity: (name, state) => this.hub.emit({ type: "tool", name, state }),
        onToolResult: (name, args, result) => this.threads.onToolResult(name, args, result),
        onNotice: (level, text) => this.hub.emit({ type: "notice", level, text }),
        onAuthExpired: () => this.authExpired(),
        onClosed: ({ unsent, ...summary }) => {
          this.store.state.usage.push(summary);
          this.store.save();
          if (this.call?.callId === summary.callId) {
            this.call = undefined;
            this.callDevice = undefined;
            this.clearFocus();
          }
          // Announcements the call never got to say are kept for the next one.
          for (const text of unsent) this.deliver(text);
        },
        hasRunningWork: () => this.threads.hasRunning(),
      });
    } catch (error) {
      if (error instanceof LiveError) {
        throw new GatewayError(error.code, error.message, error.code === "openai_auth" ? 503 : 502);
      }
      throw error;
    }
    // A relay session can end as it starts (OpenAI closed its socket): the open call stays.
    if (!call.isOpen)
      throw new GatewayError("live_rejected", "OpenAI ended the voice session as it started.", 502);
    accepted = true;
    // One call at a time: the old one ends only once its replacement exists.
    const previous = this.call;
    this.call = call;
    this.callDevice = deviceId;
    // A new call is about all threads, wherever the one before was.
    this.clearFocus();
    if (previous?.isOpen) void previous.close("replaced");
    this.hub.emit({ type: "call", callId: call.callId, state: call.state });
    if (startedEarly) tellInbox(startedEarly);
    return call;
  }

  private openCall(callId: string): CallSession {
    if (!this.call?.isOpen || this.call.callId !== callId)
      throw new GatewayError("not_found", "No such call.", 404);
    return this.call;
  }

  /** What clients show of the thread the call is inside. */
  private focus(): ThreadFocus | null {
    const card = this.inside && this.threads.get(this.inside.threadId);
    return card ? { ...card, message: this.inside!.message } : null;
  }

  private emitFocus(): void {
    this.hub.emit({ type: "focus", focus: this.focus() });
  }

  private clearFocus(): void {
    if (!this.inside) return;
    this.inside = undefined;
    this.emitFocus();
  }

  /** Takes the call into one thread, or back to all of them (`null`), at a client's request. */
  async focusCall(callId: string, threadId: string | null): Promise<void> {
    const call = this.openCall(callId);
    if (call.state === "closing") throw new GatewayError("call_ending", "The call is ending.", 409);
    try {
      await this.move(
        call,
        threadId,
        threadId === null
          ? "The user left the thread in the app: the call is back to all their threads."
          : "The user opened a thread in the app, and the call is now inside it.",
      );
    } catch (error) {
      if (error instanceof GatewayError) throw error;
      const message = (error as Error).message;
      if (error instanceof T3AuthError) throw new GatewayError("t3_auth_expired", message, 503);
      if (error instanceof T3UnreachableError)
        throw new GatewayError("t3_unreachable", message, 503);
      if (error instanceof T3RpcError) {
        log.warn(`could not enter thread ${threadId}: ${message}`);
        throw new GatewayError("not_found", "T3 Code couldn't open that thread.", 404);
      }
      throw new GatewayError("move_failed", message, 502);
    }
  }

  /** The same, asked aloud. The result is for the backend, which answers the user. */
  private async moveByVoice(call: CallSession, threadId: string | null): Promise<string> {
    const focus = await this.move(call, threadId, null);
    return focus ? enteredResult(focus) : leftResult();
  }

  /** `intro` opens what the voice says about the move; `null` when the backend says it. */
  private move(
    call: CallSession,
    threadId: string | null,
    intro: string | null,
  ): Promise<ThreadFocus | null> {
    const next = this.moves.then(() =>
      threadId === null ? this.leaveThread(call, intro) : this.enterThread(call, threadId, intro),
    );
    this.moves = next.catch(() => undefined);
    return next;
  }

  private async enterThread(
    call: CallSession,
    threadId: string,
    intro: string | null,
  ): Promise<ThreadFocus | null> {
    const known = this.threads.get(threadId);
    const { thread, message: last } = await this.look(threadId);
    if (thread.parentThreadId)
      throw new GatewayError(
        "bad_request",
        "That thread belongs to a sub-agent. Only the thread that started it can be entered.",
        400,
      );
    const project = await this.threads.projectName(thread.projectId);
    await call.setThread(threadId);
    // From here on, what the thread reports finds the call inside, and a card to report it on.
    const wasInside = this.inside !== undefined;
    let message = last;
    const inside = { threadId, message };
    this.inside = inside;
    let card = this.threads.upsert(threadId, {
      ...(thread.title ? { title: thread.title } : {}),
      project,
      link: thread.link ?? null,
      // What it reported since that read is newer.
      ...(this.threads.get(threadId) === known ? { status: threadStatus(thread) } : {}),
    });
    if (!wasInside) call.instruct(ENTERED_THREAD);
    // What it did while OpenAI switched may have been missed, so it is read again, unless it
    // reports something itself first. A slow answer still counts, but the user does not wait for it.
    const reported = () => this.threads.get(threadId) !== card || inside.message !== message;
    const again = this.look(threadId).then((latest) => {
      if (reported()) return;
      message = inside.message = latest.message;
      card = this.threads.upsert(threadId, { status: threadStatus(latest.thread) });
    });
    await beforeDeadline(again, Date.now() + REREAD_MS).catch(() => undefined);
    const focus = this.focus();
    if (intro && focus) {
      // Not news to keep, should the call drop; and what the thread reported is already said.
      const said = reported() ? { ...focus, message: null } : focus;
      call.announce(`${intro} ${describeFocus(said)}`, "");
    }
    return focus;
  }

  /** A thread as it is now, with what it last said, or the question it waits on. */
  private async look(threadId: string): Promise<{ thread: ThreadShell; message: string | null }> {
    const { thread, items } = await this.threads.read(threadId);
    const asked = thread.pendingQuestionRequestIds?.[0];
    const question = asked ? await this.threads.question(threadId, asked) : null;
    const last = speakable(lastAssistantText(items) ?? "", LAST_MESSAGE_CHARS);
    return { thread, message: question ?? (last || null) };
  }

  /** Leaving tells, at once, what the other threads reported meanwhile. */
  private async leaveThread(call: CallSession, intro: string | null): Promise<null> {
    if (!this.inside) return null;
    await call.setThread(null);
    this.clearFocus();
    call.instruct(LEFT_THREAD);
    const said: string[] = [];
    const held = this.store.state.inbox;
    if (held.length) {
      // Each gets its share, so a long one cannot push the others out.
      const share = Math.max(160, Math.floor(HELD_CHARS / held.length));
      said.push("Meanwhile, in other threads:");
      for (const item of held) said.push(speakable(item.text, share));
      this.clearInbox();
    }
    // Many do not fit in one announcement: the rest goes in the next. Should the call drop, only the
    // news is worth keeping.
    let opening = intro ? `${intro} ` : "";
    let news = "";
    const announce = () => {
      if (opening || news) call.announce(`${opening}${news}`.trim(), news);
      opening = news = "";
    };
    for (const part of said) {
      if (opening.length + news.length + 1 + part.length > APPEND_CHARS) announce();
      news += news ? ` ${part}` : part;
    }
    announce();
    return null;
  }

  private relayCall(callId: string): CallSession {
    const call = this.openCall(callId);
    if (call.transport !== "relay") throw new GatewayError("not_found", "No such relay call.", 404);
    return call;
  }

  /** The frames of a relay call; a new stream replaces the one before. */
  relayStream(callId: string): ReadableStream<Uint8Array> {
    return this.relayCall(callId).relayStream();
  }

  relayAudio(callId: string, seq: number, chunk: Uint8Array): void {
    if (!this.relayCall(callId).relayAudio(seq, chunk))
      throw new GatewayError(
        "bad_request",
        `x-hark-seq ${seq} is more than ${MAX_CHUNKS_AHEAD} chunks ahead of the next one due.`,
        400,
      );
  }

  muteRelay(callId: string, muted: boolean): void {
    this.relayCall(callId).mute(muted);
  }

  sendText(callId: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) throw new GatewayError("bad_request", "Text is empty.", 400);
    const call = this.openCall(callId);
    if (call.state === "closing") throw new GatewayError("call_ending", "The call is ending.", 409);
    call.sendText(trimmed.slice(0, 4_000));
  }

  async endCall(callId: string): Promise<void> {
    const call = this.openCall(callId);
    await call.close("hung_up");
  }

  /** Empties "While you were away" without a call telling it. */
  clearInbox(): void {
    this.store.state.inbox = [];
    this.store.save();
    this.hub.emit({ type: "inbox", inbox: [] });
  }

  /**
   * One request answered with T3 Code's tools and no call: transcribe a recording, run the backend
   * until it answers, speak the answer when asked. A turn waits for the one before it; one whose
   * client gave up, or whose device was unpaired, while it waited never starts. `signal` is the
   * request's: a reply written to a client that left reached no one.
   */
  turn(request: TurnRequest, deviceId: string, signal?: AbortSignal): Promise<TurnResult> {
    const run = this.turns.then(() => {
      if (signal?.aborted) throw new GatewayError("bad_request", "The request was cancelled.", 400);
      // The device was checked when the request came in, which may be a while ago.
      if (
        deviceId !== LOCAL_DEVICE.id &&
        !this.credentials.read().devices.some((device) => device.id === deviceId)
      )
        throw new GatewayError("unauthorized", "This device is not paired. Pair it again.", 401);
      return this.runTurn(request, deviceId, signal);
    });
    this.turns = run.catch(() => undefined);
    return run;
  }

  private async runTurn(
    request: TurnRequest,
    deviceId: string,
    signal: AbortSignal | undefined,
  ): Promise<TurnResult> {
    const turnId = `turn_${randomBytes(6).toString("hex")}`;
    const startedAt = Date.now();
    const timing = { ...TURN_TIMING, ...this.options.turnTiming };
    const deadline = startedAt + timing.answerMs;
    const config = this.config;
    const endpoint: LiveEndpoint = { apiKey: this.openaiKey(), baseUrl: config.live.baseUrl };
    // T3 Code's own timeouts are 30 seconds each: a slow T3 Code must not stretch the turn.
    const tools = await beforeDeadline(this.listTools(), deadline);
    if (!tools)
      throw new GatewayError("t3_unreachable", "T3 Code did not list its tools in time.", 503);
    const policy = toolPolicy(config.tools);
    const safetyId = safetyIdentifier(deviceId);
    const fetchImpl = this.options.fetchImpl;
    const extras = { safetyId, ...(fetchImpl ? { fetchImpl } : {}) };

    let transcript: string;
    if ("text" in request) transcript = request.text;
    else {
      const heard = await openai(
        () =>
          transcribe(endpoint, request.audio, {
            ...extras,
            model: config.turns.transcriptionModel,
            signal: AbortSignal.timeout(
              Math.max(0, Math.min(timing.transcribeMs, deadline - Date.now())),
            ),
          }),
        "OpenAI did not transcribe the recording in time.",
      );
      transcript = heard.replace(/\s+/g, " ").trim();
      if (!/[\p{L}\p{N}]/u.test(transcript))
        throw new GatewayError("no_speech", "Nothing intelligible was said in the recording.", 422);
    }

    let gate = this.turnGates.get(deviceId);
    if (!gate) {
      gate = new TurnGate();
      this.turnGates.set(deviceId, gate);
    }
    const confirm = gate.begin(request.answers);
    let authLost = false;
    const cards: Array<Promise<unknown>> = [];
    const runner = new ToolRunner(policy, {
      callTool: (name, args) => this.callTool(tools, name, args),
      gate: confirm,
      onActivity: (name, state) => this.hub.emit({ type: "tool", name, state }),
      onResult: (name, args, result) => {
        const refreshed = this.threads.onToolResult(name, args, result);
        if (refreshed) cards.push(refreshed);
      },
      onAuthExpired: () => {
        authLost = true;
        this.authExpired();
      },
    });
    const expired = () => {
      if (authLost)
        throw new GatewayError(
          "t3_auth_expired",
          "T3 Code rejected the sign-in during the request. Run `hark login` on the host.",
          503,
        );
    };
    const history = config.history ? this.store.state.turns.slice(-SEED_TURNS) : [];
    const { reply, finished } = await openai(
      async () =>
        answer(turnInput(await this.workspaceSummary("turn", deadline), history, transcript), {
          endpoint,
          config,
          tools: backendTools(tools, policy, { inCall: false }),
          runner,
          ...extras,
          deadline,
          check: expired,
        }),
      "OpenAI did not answer in time.",
    );
    expired();

    if (config.history) {
      this.store.state.turns.push(
        { role: "user", text: transcript, at: new Date(startedAt).toISOString() },
        { role: "assistant", text: reply, at: new Date().toISOString() },
      );
      this.store.save();
    }

    let audio: TurnResult["audio"] = null;
    if (request.speak) {
      try {
        const mp3 = await synthesize(endpoint, reply, {
          ...extras,
          model: config.turns.speechModel,
          voice: speechVoice(config.turns.voice, config.live.voice),
          signal: AbortSignal.timeout(timing.speechMs),
        });
        audio = { mime: "audio/mpeg", base64: Buffer.from(mp3).toString("base64") };
      } catch (error) {
        // The words still answer; the watch shows them.
        log.warn(`turn: no spoken reply: ${(error as Error).message}`);
      }
    }

    // A thread started in this turn shows with its title, not "Untitled thread".
    await within(Promise.allSettled(cards), timing.cardsMs);
    // The reply goes back now, and what it asked to confirm may be answered by the request that
    // names this turn. A fallback asked nothing, and a client that left was asked nothing.
    if (finished && !signal?.aborted) gate.delivered(turnId, confirm);
    return {
      turnId,
      transcript,
      reply,
      audio,
      threads: this.threads.list(),
      inbox: this.store.state.inbox,
    };
  }
}

/** Runs an OpenAI request of a turn, giving its failures the codes clients know. */
async function openai<T>(run: () => Promise<T>, lateMessage: string): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OpenAIError)
      throw new GatewayError(
        error.code,
        error.message,
        error.code === "openai_auth" ? 503 : error.code === "bad_request" ? 400 : 502,
      );
    if ((error as Error).name === "TimeoutError")
      throw new GatewayError("turn_failed", lateMessage, 502);
    throw error;
  }
}

/** Waits for `promise`, at most `ms`. */
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([promise, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}
