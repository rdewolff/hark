import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const VERSION = "0.3.0";

export function harkHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HARK_HOME ?? join(homedir(), ".hark");
}

/** Writes through a temp file and a rename, so a crash never leaves half a file. */
export function writeFileAtomic(path: string, data: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, data, { mode });
  renameSync(temp, path);
  chmodSync(path, mode);
}

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${(error as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// config.json

const ToolLists = z
  .object({
    direct: z.array(z.string()).default([]),
    hidden: z.array(z.string()).default([]),
    confirm: z.array(z.string()).default([]),
  })
  .default({ direct: [], hidden: [], confirm: [] });

export const ConfigSchema = z.object({
  listen: z.string().default("127.0.0.1:3774"),
  publicUrl: z.string().url().nullable().default(null),
  t3Origin: z.string().url().nullable().default(null),
  live: z
    .object({
      model: z.string().default("gpt-live-1.1"),
      voice: z.string().default("marin"),
      idleTimeoutS: z.number().int().min(5).max(60).default(30),
      baseUrl: z.string().url().default("https://api.openai.com/v1"),
    })
    .default({
      model: "gpt-live-1.1",
      voice: "marin",
      idleTimeoutS: 30,
      baseUrl: "https://api.openai.com/v1",
    }),
  backend: z
    .object({
      model: z.string().default("gpt-6-luna"),
      reasoningEffort: z.string().default("low"),
      serviceTier: z.enum(["auto", "default", "flex", "priority"]).default("auto"),
    })
    .default({ model: "gpt-6-luna", reasoningEffort: "low", serviceTier: "auto" }),
  /** Requests answered without a call (`POST /v1/turns`): how a recording is heard and the reply said. */
  turns: z
    .object({
      transcriptionModel: z.string().min(1).default("gpt-transcribe"),
      speechModel: z.string().min(1).default("gpt-4o-mini-tts"),
      /** `null`: the Live voice when the speech model has it, else marin. */
      voice: z.string().min(1).nullable().default(null),
    })
    .default({ transcriptionModel: "gpt-transcribe", speechModel: "gpt-4o-mini-tts", voice: null }),
  announce: z.enum(["mine", "all"]).default("mine"),
  limits: z
    .object({
      maxCallMinutes: z.number().positive().default(60),
      standbyCloseMinutes: z.number().positive().default(10),
    })
    .default({ maxCallMinutes: 60, standbyCloseMinutes: 10 }),
  instructions: z
    .object({
      base: z.string().nullable().default(null),
      live: z.string().nullable().default(null),
      backend: z.string().nullable().default(null),
    })
    .default({ base: null, live: null, backend: null }),
  tools: ToolLists,
  history: z.boolean().default(true),
  /** T3 Code's data folder, when not `T3CODE_HOME` or `~/.t3` (a GUI app sees no shell variables). */
  t3Home: z.string().nullable().default(null),
  /** Which T3 Code voice controls: `null` for the one on this computer, or `wsl:<distro>`. */
  t3Target: z.string().nullable().default(null),
  /** Renew the T3 Code sign-in before it expires, at the same access level. */
  t3AutoRenew: z.boolean().default(true),
});
export type Config = z.infer<typeof ConfigSchema>;

/** A file Hark cannot read: bad JSON or values that do not validate. */
export class InvalidFileError extends Error {
  override readonly name = "InvalidFileError";
  readonly file: string;
  readonly detail: string;
  constructor(file: string, detail: string, message: string) {
    super(message);
    this.file = file;
    this.detail = detail;
  }
}

function issuesText(error: z.ZodError): string {
  return error.issues.map((issue) => `  ${issue.path.join(".")}: ${issue.message}`).join("\n");
}

function readJsonFile(path: string): unknown {
  try {
    return readJson(path);
  } catch (error) {
    throw new InvalidFileError(path, (error as Error).message, (error as Error).message);
  }
}

export function configPath(home = harkHome()): string {
  return join(home, "config.json");
}

/** The raw object in config.json (`{}` when missing), for edits that keep unknown keys. */
export function readConfigFile(home = harkHome()): Record<string, unknown> {
  const raw = readJsonFile(configPath(home)) ?? {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new InvalidFileError(configPath(home), "not an object", `${configPath(home)} is invalid`);
  return raw as Record<string, unknown>;
}

export function parseConfig(raw: unknown, path = "config.json"): Config {
  const parsed = ConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issues = issuesText(parsed.error);
    throw new InvalidFileError(path, issues, `${path} is invalid:\n${issues}`);
  }
  return parsed.data;
}

export function loadConfig(home = harkHome()): Config {
  const path = configPath(home);
  return parseConfig(readJsonFile(path), path);
}

// ---------------------------------------------------------------------------
// credentials.json

const DeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  tokenSha256: z.string(),
  createdAt: z.string(),
  lastSeenAt: z.string().nullable(),
});
export type Device = z.infer<typeof DeviceSchema>;

const CredentialsSchema = z.object({
  openaiApiKey: z.string().nullable().default(null),
  t3: z
    .object({
      origin: z.string(),
      accessToken: z.string(),
      expiresAt: z.string(),
      clientId: z.string(),
      access: z.string().nullable().default(null),
    })
    .nullable()
    .default(null),
  devices: z.array(DeviceSchema).default([]),
  pairing: z.array(z.object({ codeSha256: z.string(), expiresAt: z.string() })).default([]),
});
export type Credentials = z.infer<typeof CredentialsSchema>;

/**
 * Seals a secret for storage (the desktop app's is Electron `safeStorage`). Without one, secrets
 * stay in credentials.json as they always have.
 */
export interface Sealer {
  /** Text that is safe to store in JSON. */
  seal(plain: string): string;
  /** `null` when the value cannot be opened: keychain entry gone, another user, another machine. */
  open(sealed: string): string | null;
}

export type SecretName = "openaiApiKey" | "t3";
type T3Grant = NonNullable<Credentials["t3"]>;

const VaultSchema = z.object({
  version: z.literal(1).default(1),
  openaiApiKey: z.string().nullable().default(null),
  t3: z
    .object({
      origin: z.string(),
      expiresAt: z.string(),
      clientId: z.string(),
      access: z.string().nullable().default(null),
      accessToken: z.string(),
    })
    .nullable()
    .default(null),
});
type Vault = z.infer<typeof VaultSchema>;

/** Thrown when the sealer refuses to seal (a locked keychain). */
export class SealError extends Error {
  override readonly name = "SealError";
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * credentials.json is shared by `hark serve` and the other CLI commands (`pair`, `revoke`), so it is
 * re-read whenever the file changed on disk, and every change is a read-modify-write.
 *
 * With a sealer (the desktop app), the two secrets live sealed in vault.json instead, and
 * credentials.json keeps devices and pairing codes. The secret fields already in credentials.json
 * are the command line's own copy: never used, and written back exactly as they were.
 */
export class CredentialStore {
  readonly path: string;
  readonly vaultPath: string;
  readonly sealer: Sealer | undefined;
  private cached: Credentials | undefined;
  private cachedMtimeMs = -1;
  private vaultCached: { mtimeMs: number; vault: Vault; open: OpenedVault } | undefined;

  constructor(home = harkHome(), sealer?: Sealer) {
    this.path = join(home, "credentials.json");
    this.vaultPath = join(home, "vault.json");
    this.sealer = sealer;
  }

  get store(): "keychain" | "file" {
    return this.sealer ? "keychain" : "file";
  }

  /** credentials.json as stored, the command line's secrets included. */
  readFile(): Credentials {
    const mtimeMs = existsSync(this.path) ? statSync(this.path).mtimeMs : 0;
    if (this.cached && mtimeMs === this.cachedMtimeMs) return this.cached;
    const parsed = CredentialsSchema.safeParse(readJsonFile(this.path) ?? {});
    if (!parsed.success)
      throw new InvalidFileError(
        this.path,
        issuesText(parsed.error),
        `${this.path} is invalid: ${parsed.error.message}`,
      );
    this.cached = parsed.data;
    this.cachedMtimeMs = mtimeMs;
    return parsed.data;
  }

  /** vault.json as stored (sealed values), or `null` when there is none. */
  readVault(): Vault | null {
    return this.vaultState()?.vault ?? null;
  }

  private vaultState(): { vault: Vault; open: OpenedVault } | null {
    if (!existsSync(this.vaultPath)) {
      this.vaultCached = undefined;
      return null;
    }
    const mtimeMs = statSync(this.vaultPath).mtimeMs;
    if (this.vaultCached?.mtimeMs === mtimeMs) return this.vaultCached;
    const parsed = VaultSchema.safeParse(readJsonFile(this.vaultPath) ?? {});
    if (!parsed.success)
      throw new InvalidFileError(
        this.vaultPath,
        issuesText(parsed.error),
        `${this.vaultPath} is invalid: ${parsed.error.message}`,
      );
    const vault = parsed.data;
    // Opening is a keychain call: done once per change of the file.
    const open: OpenedVault = { openaiApiKey: null, t3: null };
    if (this.sealer && vault.openaiApiKey) open.openaiApiKey = this.sealer.open(vault.openaiApiKey);
    if (this.sealer && vault.t3) {
      const token = this.sealer.open(vault.t3.accessToken);
      open.t3 = token === null ? null : { ...vault.t3, accessToken: token };
    }
    this.vaultCached = { mtimeMs, vault, open };
    return this.vaultCached;
  }

  read(): Credentials {
    const file = this.readFile();
    if (!this.sealer) return file;
    const opened = this.vaultState()?.open ?? { openaiApiKey: null, t3: null };
    return { ...file, openaiApiKey: opened.openaiApiKey, t3: opened.t3 };
  }

  update(change: (current: Credentials) => Credentials): Credentials {
    this.cachedMtimeMs = -1;
    this.vaultCached = undefined;
    const current = this.read();
    const next = change(current);
    if (!this.sealer) {
      this.writeFile(next);
      return next;
    }
    const secrets: Partial<Pick<Credentials, SecretName>> = {};
    if (!sameJson(next.openaiApiKey, current.openaiApiKey))
      secrets.openaiApiKey = next.openaiApiKey;
    if (!sameJson(next.t3, current.t3)) secrets.t3 = next.t3;
    if (Object.keys(secrets).length) this.writeSecrets(secrets);
    if (!sameJson(next.devices, current.devices) || !sameJson(next.pairing, current.pairing)) {
      const file = this.readFile();
      this.writeFile({ ...file, devices: next.devices, pairing: next.pairing });
    }
    return this.read();
  }

  /** Replaces secrets in the vault; `null` removes one (even an unreadable one). */
  writeSecrets(secrets: Partial<Pick<Credentials, SecretName>>): void {
    const sealer = this.sealer;
    if (!sealer) {
      this.writeFile({ ...this.readFile(), ...secrets });
      return;
    }
    // A copy: a write that fails must leave the cached vault as the file still is.
    const vault: Vault = structuredClone(this.readVault() ?? VaultSchema.parse({}));
    const seal = (plain: string) => {
      try {
        return sealer.seal(plain);
      } catch (error) {
        throw new SealError((error as Error).message);
      }
    };
    if ("openaiApiKey" in secrets)
      vault.openaiApiKey = secrets.openaiApiKey ? seal(secrets.openaiApiKey) : null;
    if ("t3" in secrets) {
      const grant = secrets.t3 as T3Grant | null | undefined;
      vault.t3 = grant
        ? {
            origin: grant.origin,
            expiresAt: grant.expiresAt,
            clientId: grant.clientId,
            access: grant.access,
            accessToken: seal(grant.accessToken),
          }
        : null;
    }
    writeFileAtomic(this.vaultPath, `${JSON.stringify(vault, null, 2)}\n`);
    this.vaultCached = undefined;
  }

  private writeFile(next: Credentials): void {
    writeFileAtomic(this.path, `${JSON.stringify(next, null, 2)}\n`);
    this.cached = undefined;
    this.cachedMtimeMs = -1;
  }

  /** The command line's own copy of the secrets, in credentials.json. */
  cliCopy(): Pick<Credentials, SecretName> {
    const file = this.readFile();
    return { openaiApiKey: file.openaiApiKey, t3: file.t3 };
  }

  /** Vault entries that exist and do not open. They are kept until the user enters the value again. */
  unreadable(): SecretName[] {
    if (!this.sealer) return [];
    const state = this.vaultState();
    if (!state) return [];
    const out: SecretName[] = [];
    if (state.vault.openaiApiKey && state.open.openaiApiKey === null) out.push("openaiApiKey");
    if (state.vault.t3 && state.open.t3 === null) out.push("t3");
    return out;
  }

  /** For each secret the vault lacks (or cannot open): seal the command line's copy, then clear it there. */
  adoptCliCopy(): void {
    if (!this.sealer) return;
    const copy = this.cliCopy();
    const current = this.read();
    const take: Partial<Pick<Credentials, SecretName>> = {};
    if (copy.openaiApiKey && !current.openaiApiKey) take.openaiApiKey = copy.openaiApiKey;
    if (copy.t3 && !current.t3) take.t3 = copy.t3;
    if (!Object.keys(take).length) return;
    this.writeSecrets(take);
    const file = this.readFile();
    this.writeFile({
      ...file,
      ...("openaiApiKey" in take ? { openaiApiKey: null } : {}),
      ...("t3" in take ? { t3: null } : {}),
    });
  }

  /** Removes the plaintext secrets from credentials.json. */
  clearCliCopy(): void {
    const file = this.readFile();
    if (file.openaiApiKey === null && file.t3 === null) return;
    this.writeFile({ ...file, openaiApiKey: null, t3: null });
  }
}

type OpenedVault = Pick<Credentials, SecretName>;

// ---------------------------------------------------------------------------
// gateway.lock: one gateway per Hark home.

export interface LockInfo {
  pid: number;
  host: "app" | "cli";
  version: string;
  listen: string;
  instance: string;
  startedAt: string;
}

export const LOCK_FRESH_MS = 20_000;
const LOCK_TOUCH_MS = 5_000;

/** Another gateway holds the folder, or a file cannot be read. */
export class GatewayBlockedError extends Error {
  override readonly name = "GatewayBlockedError";
  readonly blocked:
    | {
        reason: "other_gateway";
        other: { pid: number | null; host: "app" | "cli" | null; version: string | null };
      }
    | { reason: "invalid_file"; file: string; message: string };
  constructor(blocked: GatewayBlockedError["blocked"]) {
    super(
      blocked.reason === "invalid_file"
        ? `Hark can't read ${blocked.file}: ${blocked.message}`
        : blocked.other.pid
          ? `Another Hark gateway (pid ${blocked.other.pid}) is already running for this folder.`
          : "Another Hark gateway is already running on this port.",
    );
    this.blocked = blocked;
  }
}

/** `process.kill(pid, 0)` succeeds, or fails only for lack of permission. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function lockPath(home: string): string {
  return join(home, "gateway.lock");
}

/** The lock's holder when it is held (alive and fresh), else `null`. */
export function readLock(home: string, now = Date.now()): LockInfo | null {
  const path = lockPath(home);
  let info: LockInfo;
  let mtimeMs: number;
  try {
    info = JSON.parse(readFileSync(path, "utf8")) as LockInfo;
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  return pidAlive(info.pid) && now - mtimeMs < LOCK_FRESH_MS ? info : null;
}

export interface GatewayLock {
  readonly info: LockInfo;
  release(): void;
}

/**
 * Takes `gateway.lock`. It is held when its pid is alive and it was touched in the last 20 seconds.
 * A live pid with an older file gets one more look after `staleWaitMs` (a holder waking from sleep
 * refreshes it; a reused pid does not). A lock with the caller's own pid is the caller's.
 */
export async function acquireGatewayLock(
  home: string,
  info: Omit<LockInfo, "pid" | "startedAt">,
  options: { staleWaitMs?: number } = {},
): Promise<GatewayLock> {
  const path = lockPath(home);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const full: LockInfo = { ...info, pid: process.pid, startedAt: new Date().toISOString() };
  const data = `${JSON.stringify(full, null, 2)}\n`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (createLockFile(path, data)) return holdLock(path, full);
    let existing: LockInfo | null = null;
    let text: string | null = null;
    let mtimeMs = 0;
    try {
      text = readFileSync(path, "utf8");
      mtimeMs = statSync(path).mtimeMs;
      existing = JSON.parse(text) as LockInfo;
    } catch {
      existing = null; // unreadable: stale (a lock always appears whole, see createLockFile)
    }
    if (existing && existing.pid !== process.pid && pidAlive(existing.pid)) {
      let fresh = Date.now() - mtimeMs < LOCK_FRESH_MS;
      if (!fresh) {
        await new Promise((resolve) => setTimeout(resolve, options.staleWaitMs ?? 6_000));
        try {
          fresh = Date.now() - statSync(path).mtimeMs < LOCK_FRESH_MS;
        } catch {
          fresh = false;
        }
      }
      if (fresh)
        throw new GatewayBlockedError({
          reason: "other_gateway",
          other: {
            pid: existing.pid,
            host: existing.host ?? null,
            version: existing.version ?? null,
          },
        });
    }
    // Remove the stale lock only if it is still the one judged stale: another starter may have
    // replaced it with its own in the meantime.
    let unchanged: boolean;
    try {
      unchanged = readFileSync(path, "utf8") === text;
    } catch {
      unchanged = text === null;
    }
    if (unchanged) rmSync(path, { force: true });
  }
  throw new Error(`Could not take ${path}.`);
}

/**
 * Creates the lock file whole, or not at all: written beside it, then linked into place. A second
 * starter never reads it empty and mistakes it for a stale one. `false` when a lock exists.
 */
function createLockFile(path: string, data: string): boolean {
  const draft = `${path}.${process.pid}.${randomBytes(6).toString("hex")}`;
  writeFileSync(draft, data, { mode: 0o600 });
  try {
    linkSync(draft, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    // A file system without hard links: create it in place.
    try {
      writeFileSync(path, data, { flag: "wx", mode: 0o600 });
      return true;
    } catch (inner) {
      if ((inner as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw inner;
    }
  } finally {
    rmSync(draft, { force: true });
  }
}

function holdLock(path: string, info: LockInfo): GatewayLock {
  const timer = setInterval(() => {
    try {
      const now = new Date();
      utimesSync(path, now, now);
    } catch {
      // removed under us; the next start will notice
    }
  }, LOCK_TOUCH_MS);
  timer.unref();
  let released = false;
  return {
    info,
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      try {
        const current = JSON.parse(readFileSync(path, "utf8")) as LockInfo;
        if (current.pid === info.pid && current.instance === info.instance) rmSync(path);
      } catch {
        // already gone
      }
    },
  };
}

// ---------------------------------------------------------------------------
// state.json

export type CardStatus =
  | "running"
  | "needs_input"
  | "needs_approval"
  | "completed"
  | "failed"
  | "interrupted";

const CardSchema = z.object({
  threadId: z.string(),
  title: z.string(),
  project: z.string().nullable(),
  link: z.string().nullable(),
  status: z.enum([
    "running",
    "needs_input",
    "needs_approval",
    "completed",
    "failed",
    "interrupted",
  ]),
  updatedAt: z.string(),
});
export type ThreadCard = z.infer<typeof CardSchema>;

const TurnSchema = z.object({
  role: z.enum(["user", "assistant"]),
  text: z.string(),
  at: z.string(),
});
export type Turn = z.infer<typeof TurnSchema>;

const StateSchema = z.object({
  cursors: z.record(z.string(), z.string()).default({}),
  watch: z.record(z.string(), CardSchema).default({}),
  inbox: z.array(z.object({ at: z.string(), text: z.string() })).default([]),
  turns: z.array(TurnSchema).default([]),
  usage: z
    .array(
      z.object({
        callId: z.string(),
        startedAt: z.string(),
        seconds: z.number(),
        reason: z.string().nullable(),
        confirmed: z.boolean(),
      }),
    )
    .default([]),
});
export type State = z.infer<typeof StateSchema>;

export const LIMITS = { inbox: 20, turns: 40, usage: 200, settledWatchDays: 7 } as const;

/** state.json: owned by `hark serve` alone, so it lives in memory and is written after each change. */
export class StateStore {
  readonly path: string;
  readonly state: State;
  private readonly persist: boolean;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(home = harkHome(), options: { persist?: boolean } = {}) {
    this.path = join(home, "state.json");
    this.persist = options.persist ?? true;
    const parsed = StateSchema.safeParse(readJson(this.path) ?? {});
    this.state = parsed.success ? parsed.data : StateSchema.parse({});
    this.prune();
  }

  /** Coalesces writes made in the same tick. */
  save(): void {
    this.prune();
    if (!this.persist || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 0);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.persist) return;
    writeFileAtomic(this.path, `${JSON.stringify(this.state, null, 2)}\n`);
  }

  private prune(now = Date.now()): void {
    const s = this.state;
    if (s.inbox.length > LIMITS.inbox) s.inbox.splice(0, s.inbox.length - LIMITS.inbox);
    if (s.turns.length > LIMITS.turns) s.turns.splice(0, s.turns.length - LIMITS.turns);
    if (s.usage.length > LIMITS.usage) s.usage.splice(0, s.usage.length - LIMITS.usage);
    const cutoff = now - LIMITS.settledWatchDays * 86_400_000;
    for (const [id, card] of Object.entries(s.watch)) {
      const settled =
        card.status !== "running" &&
        card.status !== "needs_input" &&
        card.status !== "needs_approval";
      if (settled && Date.parse(card.updatedAt) < cutoff) delete s.watch[id];
    }
  }
}
