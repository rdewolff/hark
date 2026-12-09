/** User-facing wording. No DOM or React: the gateway uses it too. */
import type { ErrorCode, NoticeCode } from "./wire.ts";

export class HarkError extends Error {
  override readonly name = "HarkError";
  readonly code: ErrorCode;
  readonly status: number;
  constructor(code: ErrorCode, message: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/**
 * Who reads a message decides what the fix is called:
 * - "cli": the gateway runs under `hark serve`;
 * - "app": the desktop app's own window;
 * - "app-remote": a phone or browser paired with a gateway that runs in the desktop app.
 */
export type Audience = "cli" | "app" | "app-remote";

type Wording = { cli: string; app: string; "app-remote": string };

const ERROR_TEXT: Partial<Record<ErrorCode, Wording>> = {
  openai_auth: {
    cli: "OpenAI rejected the API key, or none is set. Run `hark login` on the host, or set OPENAI_API_KEY.",
    app: "OpenAI rejected the API key. Enter a working key in Settings.",
    "app-remote": "OpenAI rejected the API key. Enter a working key in Hark on the computer.",
  },
  t3_unreachable: {
    cli: "T3 Code isn't reachable from the gateway. Check that T3 Code is running on the host.",
    app: "T3 Code isn't running. Open it to make calls.",
    "app-remote": "T3 Code isn't running on the computer.",
  },
  t3_auth_expired: {
    cli: "The gateway's T3 Code sign-in expired. Run `hark login` on the host.",
    app: "Hark's connection to T3 Code ended. Reconnect in Settings.",
    "app-remote": "Hark's connection to T3 Code ended. Open Hark on the computer to reconnect.",
  },
  unauthorized: {
    cli: "This device is no longer paired. Pair it again with a code from `hark pair`.",
    app: "This device is no longer paired. Pair it again with a code from `hark pair`.",
    "app-remote": "This device is no longer paired. Pair it again from Hark on the computer.",
  },
  network: {
    cli: "Can't reach the Hark gateway. Check that `hark serve` is running and this device can reach it.",
    app: "Hark's gateway isn't answering. Restart Hark.",
    "app-remote": "Can't reach Hark on the computer. Check that Hark is open there.",
  },
};

const SAME_TEXT: Partial<Record<ErrorCode, string>> = {
  openai_quota:
    "OpenAI's rate limit or quota is reached. Try again later or check the API account's billing.",
  gateway_down: "Hark isn't running its gateway right now.",
  keychain_failed: "Hark couldn't save to the system keychain.",
  no_public_url: "Phones need an HTTPS address for this computer first.",
  t3_not_installed: "T3 Code isn't on this computer yet.",
  t3_not_running: "Open T3 Code. This step continues by itself.",
  t3_cli_missing: "Hark couldn't find T3 Code's `t3` command, so it needs a code this once.",
  t3_wrong_code_kind:
    "That is a Hark pairing code, for phones. This field needs a code from T3 Code.",
  openai_key_rejected: "OpenAI rejected the API key.",
  no_speech: "Hark didn't hear anything in that recording. Try again.",
  turn_failed: "OpenAI couldn't answer that request. Try again in a moment.",
  tailscale_not_logged_in: "Open Tailscale and sign in, then check again.",
  tailscale_failed: "Tailscale couldn't turn on phone access. Check Tailscale, then try again.",
};

/** What to tell the user for each failure, and what fixes it. */
export function describeError(error: unknown, audience: Audience = "cli"): string {
  if (!(error instanceof HarkError)) return error instanceof Error ? error.message : String(error);
  // The gateway itself could not reach something (OpenAI, to check a key): its message says what.
  if (error.code === "network" && error.status > 0) return error.message;
  const worded = ERROR_TEXT[error.code];
  if (worded) return worded[audience];
  const same = SAME_TEXT[error.code];
  if (same) return same;
  switch (error.code) {
    case "live_rejected":
      return audience !== "cli" && /could not reach openai/i.test(error.message)
        ? "Can't reach OpenAI. Check the internet connection."
        : `OpenAI refused the voice session. ${error.message}`;
    case "microphone_denied":
      return audience === "app"
        ? "Hark isn't allowed to use the microphone."
        : "Microphone access is blocked. Allow it for this site in the browser or system settings.";
    default:
      // t3_too_old, t3_cli_failed, t3_refused, openai_model_unavailable and the rest carry their
      // own specific message from the gateway.
      return error.message;
  }
}

const NOTICE_TEXT: Partial<Record<NoticeCode, Omit<Wording, "cli">>> = {
  t3_auth_expired: {
    app: ERROR_TEXT.t3_auth_expired!.app,
    "app-remote": ERROR_TEXT.t3_auth_expired!["app-remote"],
  },
  t3_renewal_failed: {
    app: "Hark could not renew its connection to T3 Code. Reconnect in Settings.",
    "app-remote": "Hark could not renew its connection to T3 Code. Open Hark on the computer.",
  },
  openai_auth: {
    app: ERROR_TEXT.openai_auth!.app,
    "app-remote": ERROR_TEXT.openai_auth!["app-remote"],
  },
};

/**
 * A notice the gateway broadcast, worded for whoever reads it. The gateway cannot know its reader,
 * so it sends a code and a text for clients that do not know the code.
 */
export function describeNotice(
  code: string | undefined,
  audience: Audience,
  fallbackText: string,
): string {
  if (!code || audience === "cli") return fallbackText;
  return NOTICE_TEXT[code as NoticeCode]?.[audience] ?? fallbackText;
}

/** The notices `useGateway` raises from the snapshot, which the app replaces with its setup. */
export const SETUP_NOTICES = {
  notSignedIn: {
    cli: "The gateway isn't signed in to T3 Code. Run `hark login` on the host.",
    "app-remote": "Hark isn't connected to T3 Code. Finish setting up Hark on the computer.",
  },
  noKey: {
    cli: "The gateway has no OpenAI API key, so calls can't start. Run `hark login` on the host, or set OPENAI_API_KEY.",
    "app-remote": "Hark has no OpenAI key yet. Finish setting up Hark on the computer.",
  },
} as const;
