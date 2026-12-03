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
  | { type: "notice"; level: "info" | "warning" | "error"; text: string }
  | { type: "inbox"; inbox: InboxItem[] };

export interface GatewaySnapshot {
  version: string;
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
  minutesToday: number;
}

export type ErrorCode =
  | "openai_auth"
  | "openai_quota"
  | "live_rejected"
  | "t3_unreachable"
  | "t3_auth_expired"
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
  | "webrtc";

export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}
