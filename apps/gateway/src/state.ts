import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";

export const VERSION = "0.1.0";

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
  announce: z.enum(["mine", "all"]).default("mine"),
  limits: z
    .object({
      maxCallMinutes: z.number().positive().default(60),
      standbyCloseMinutes: z.number().positive().default(10),
    })
    .default({ maxCallMinutes: 60, standbyCloseMinutes: 10 }),
  instructions: z
    .object({
      live: z.string().nullable().default(null),
      backend: z.string().nullable().default(null),
    })
    .default({ live: null, backend: null }),
  tools: ToolLists,
  history: z.boolean().default(true),
});
export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(home = harkHome()): Config {
  const path = join(home, "config.json");
  const parsed = ConfigSchema.safeParse(readJson(path) ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `  ${issue.path.join(".")}: ${issue.message}`,
    );
    throw new Error(`${path} is invalid:\n${issues.join("\n")}`);
  }
  return parsed.data;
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
 * credentials.json is shared by `hark serve` and the other CLI commands (`pair`, `revoke`), so it is
 * re-read whenever the file changed on disk, and every change is a read-modify-write.
 */
export class CredentialStore {
  readonly path: string;
  private cached: Credentials | undefined;
  private cachedMtimeMs = -1;

  constructor(home = harkHome()) {
    this.path = join(home, "credentials.json");
  }

  read(): Credentials {
    const mtimeMs = existsSync(this.path) ? statSync(this.path).mtimeMs : 0;
    if (this.cached && mtimeMs === this.cachedMtimeMs) return this.cached;
    const parsed = CredentialsSchema.safeParse(readJson(this.path) ?? {});
    if (!parsed.success) throw new Error(`${this.path} is invalid: ${parsed.error.message}`);
    this.cached = parsed.data;
    this.cachedMtimeMs = mtimeMs;
    return parsed.data;
  }

  update(change: (current: Credentials) => Credentials): Credentials {
    this.cachedMtimeMs = -1;
    const next = change(this.read());
    writeFileAtomic(this.path, `${JSON.stringify(next, null, 2)}\n`);
    this.cached = undefined;
    this.cachedMtimeMs = -1;
    return next;
  }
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

// ---------------------------------------------------------------------------
// T3 Code discovery

/** The running T3 Code server writes its address to `$T3CODE_HOME/userdata/server-runtime.json`. */
export function discoverT3Origin(env: NodeJS.ProcessEnv = process.env): string | null {
  const t3Home = env.T3CODE_HOME ?? join(homedir(), ".t3");
  const runtime = readJson(join(t3Home, "userdata", "server-runtime.json")) as
    | { origin?: unknown }
    | undefined;
  return typeof runtime?.origin === "string" ? runtime.origin : null;
}
