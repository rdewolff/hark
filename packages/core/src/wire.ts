/** What the gateway sends and receives. The gateway's own types are checked against these. */

export type CardStatus =
  | "running"
  | "needs_input"
  | "needs_approval"
  | "completed"
  | "failed"
  | "interrupted";

export interface ThreadCard {
  threadId: string;
  title: string;
  project: string | null;
  link: string | null;
  status: CardStatus;
  updatedAt: string;
}

/** The one thread a call is inside: the user talks with it alone until they leave. */
export interface ThreadFocus extends ThreadCard {
  /** Its last message, or the question it waits on, as plain speech; `null` if it said nothing. */
  message: string | null;
}

export type GatewayCallState = "connecting" | "active" | "standby" | "closing" | "closed";

export interface InboxItem {
  at: string;
  text: string;
}

export type HubEvent =
  | { type: "threads"; threads: ThreadCard[] }
  | { type: "tool"; name: string; state: "running" | "done" | "failed" }
  | {
      type: "call";
      callId: string | null;
      state: GatewayCallState;
      reason?: string;
      seconds?: number;
    }
  | {
      type: "notice";
      level: "info" | "warning" | "error";
      text: string;
      /** Lets a client word the notice for its reader (`describeNotice`); `text` is the fallback. */
      code?: NoticeCode;
    }
  | { type: "inbox"; inbox: InboxItem[] }
  /** The call went into a thread, that thread changed, or the call is back to all of them. */
  | { type: "focus"; focus: ThreadFocus | null };

/** Codes a notice may carry. */
export type NoticeCode =
  | "t3_auth_expired"
  | "t3_expiring"
  | "t3_renewal_failed"
  | "openai_auth"
  | "secret_unreadable"
  | "microphone_lost";

/** Who runs the gateway: `hark serve` ("cli") or the desktop app ("app"). */
export type GatewayHost = "app" | "cli";

export interface BasePrompt {
  base: string;
  revision: string;
}
export const BASE_PROMPT_LIMIT = 4000;

export interface GatewaySnapshot {
  version: string;
  host: GatewayHost;
  environment: {
    origin: string | null;
    signedIn: boolean;
    expiresAt: string | null;
    access: string | null;
  };
  /** Whether the gateway has an OpenAI API key to start calls with. */
  voiceConfigured: boolean;
  call: { callId: string; state: string; startedAt: string } | null;
  threads: ThreadCard[];
  inbox: InboxItem[];
  /**
   * The thread the call is inside, `null` when it is about all of them. Absent on a gateway that
   * cannot enter one (before 0.3.0).
   */
  focus?: ThreadFocus | null;
  minutesToday: number;
}

export type ErrorCode =
  | "openai_auth"
  | "openai_quota"
  | "live_rejected"
  | "t3_unreachable"
  | "t3_auth_expired"
  /** A turn's recording held nothing intelligible. */
  | "no_speech"
  /** OpenAI failed a turn for another reason than the key or the quota. */
  | "turn_failed"
  /** The call could not enter the thread, or leave it: it is still where it was. */
  | "move_failed"
  | "unauthorized"
  | "invalid_code"
  | "rate_limited"
  | "forbidden"
  | "bad_request"
  | "not_found"
  | "call_ending"
  | "internal"
  | "network"
  | "microphone_denied"
  | "webrtc"
  | "gateway_down"
  | "keychain_failed"
  | "no_public_url"
  | "t3_not_installed"
  | "t3_not_running"
  | "t3_too_old"
  | "t3_cli_missing"
  | "t3_cli_failed"
  | "t3_wrong_code_kind"
  | "t3_refused"
  | "openai_key_rejected"
  | "openai_model_unavailable"
  | "tailscale_permission_denied"
  | "tailscale_not_logged_in"
  | "tailscale_failed";

export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}

// ---------------------------------------------------------------------------
// Turns (`POST /v1/turns`): one request in, one short answer out, with no call open.

/** What `POST /v1/turns` takes as a recording, by content type. */
export const TURN_AUDIO_TYPES = [
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
] as const;
export type TurnAudioType = (typeof TURN_AUDIO_TYPES)[number];

/** Typed requests, after trimming. */
export const TURN_TEXT_MAX_CHARS = 4_000;
/** One recorded utterance. */
export const TURN_AUDIO_MAX_BYTES = 2 * 1024 * 1024;

export interface TurnResult {
  /**
   * Names this turn from its start. A request that follows this reply, once the client showed or
   * spoke it to the user, sends it back as `answers`: that is how a question this reply asked
   * ("Delete the Website project?") gets its yes.
   */
  turnId: string;
  /** The user's words: the transcription, or the text that was sent. */
  transcript: string;
  /** Plain speech, one to three short sentences. */
  reply: string;
  /** MP3 of `reply`; `null` when speaking was off or synthesis failed. */
  audio: { mime: "audio/mpeg"; base64: string } | null;
  /** As in `GET /v1/state`, after the turn. */
  threads: ThreadCard[];
  inbox: InboxItem[];
}

// ---------------------------------------------------------------------------
// Relay calls (experimental): a live call whose audio passes through the gateway over plain HTTPS,
// for a client without WebRTC (the watch).

/** A relay call's audio, both ways: 16-bit little-endian PCM, mono, 16 kHz. */
export interface RelayAudio {
  format: "pcm16";
  rate: 16000;
}

/** `POST /v1/calls` for a relay call. A body of `{ sdp }` still starts a WebRTC call. */
export interface RelayCallRequest {
  transport: "relay";
  audio: RelayAudio;
}

export interface RelayCallResult {
  callId: string;
  audio: RelayAudio;
}

/**
 * Frame types of `GET /v1/calls/:id/stream`. A frame is 1 byte of type, 4 bytes of payload length
 * (unsigned, big-endian), then the payload. Clients skip types they do not know.
 */
export const RELAY_FRAME = {
  /** PCM16 little-endian, mono, 16 kHz: the voice, to be played in order. */
  audio: 0x01,
  /** UTF-8 JSON: one GPT-Live session event, as a WebRTC client reads it from the data channel. */
  session: 0x02,
  /** UTF-8 JSON: a `HubEvent`: `call` for this call, `tool`, `notice`. */
  hub: 0x03,
  /** No payload: drop the voice's audio not played yet (the user interrupted). */
  flush: 0x04,
  /** No payload: sent when nothing else was sent for 5 seconds. */
  keepalive: 0x05,
} as const;

// ---------------------------------------------------------------------------
// Admin API (`/v1/admin/*`): answered only to the desktop app's own window.

export type ListenError = "in_use" | "denied" | "unavailable" | null;

export interface T3TargetStatus {
  /** "native", "wsl:Ubuntu", "wsl:default" */
  id: string;
  kind: "native" | "wsl";
  /** "This computer", "WSL (Ubuntu)" */
  label: string;
  running: boolean;
  serverVersion: string | null;
  /** The numeric x.y.z of serverVersion is at least 0.1.13. */
  supported: boolean;
  /** A `t3` command was found for it, so Hark can sign in without a code. */
  selfSignIn: boolean;
}

export type SecretName = "openaiApiKey" | "t3";

export interface AdminStatus {
  version: string;
  home: string;
  listen: { address: string; ok: boolean; error: ListenError };
  t3: {
    targets: T3TargetStatus[];
    selected: string | null;
    /** The T3 home folder exists. */
    installed: boolean;
    signedIn: boolean;
    access: string | null;
    expiresAt: string | null;
    /** Hark renews the sign-in by itself. */
    renews: boolean;
  };
  /** source: "app" = the vault; "file" = credentials.json (no sealer); "env" = OPENAI_API_KEY. */
  openai: { configured: boolean; source: "app" | "file" | "env" | null; hint: string | null };
  secrets: {
    store: "keychain" | "file";
    unreadable: SecretName[];
    cliCopy: { openaiApiKey: boolean; t3: boolean };
    /** What the command line's own copy holds, for the "Existing setup" screen. */
    cliCopyDetail: {
      openaiHint: string | null;
      t3: { access: string | null; expiresAt: string } | null;
    };
  };
  phone: { publicUrl: string | null; devices: number };
}

export interface DeviceInfo {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
}

export interface PairingCodeResult {
  code: string;
  expiresAt: string;
  url: string;
  qrSvg: string;
}

/** The `config.json` keys Settings edits. */
export interface AdminConfig {
  announce: "mine" | "all";
  history: boolean;
  instructions: { base: string | null };
  limits: { maxCallMinutes: number; standbyCloseMinutes: number };
  listen: string;
  publicUrl: string | null;
  t3Home: string | null;
  t3Target: string | null;
}

export interface DoctorCheck {
  id: string;
  level: "pass" | "warn" | "fail";
  text: string;
}

export interface DoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
}

export interface RemoteStatus {
  publicUrl: string | null;
  /** GET <publicUrl>/v1/health returned this gateway's instance id. */
  reachable: boolean | null;
  tailscale: {
    state: "missing" | "stopped" | "no_https" | "ready" | "serving";
    /** https://<name>:<port> that Serve gives or would give. */
    url: string | null;
    /** The command the app would run, shown before running it. */
    command: string | null;
  };
}
