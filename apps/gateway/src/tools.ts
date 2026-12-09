import type { Config } from "./state.ts";
import { type McpCallResult, type McpTool, resultText, T3AuthError } from "./t3.ts";

/** Loaded into the backend up front. Everything else waits behind tool search. */
export const DEFAULT_DIRECT = [
  "t3_project_list",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_read",
  "t3_thread_launch",
  "t3_thread_send",
  "t3_thread_interrupt",
  "t3_queue",
  "t3_pending_request",
  "t3_thread_configure",
  "orchestrator_capabilities",
];

/**
 * Never offered. Some refuse outside callers; others block for minutes (`t3_thread_wait`) or need
 * files the voice cannot provide. Names ending in `*` are prefixes.
 */
export const DEFAULT_HIDDEN = [
  "delegate_task",
  "task_status",
  "task_cancel",
  "create_threads",
  "request_secret",
  "t3_background_wait",
  "t3_submit_output",
  "t3_thread_wait",
  "t3_worktree_handoff",
  "t3_feedback",
  "html_*",
  "preview_*",
  "t3_preview_*",
  "device_*",
  "t3_attachment_*",
  "t3_thread_send_attachments",
];

/** Run only after the user said yes out loud. `tool:action` matches `arguments.action`. */
export const DEFAULT_CONFIRM = [
  "t3_project_delete",
  "pull_request_merge",
  "delete_scheduled_task",
  "t3_environment_unlink",
];

export const END_CALL = "end_call";
export const OUTPUT_LIMIT = 8_000;

export interface ToolPolicy {
  direct: Set<string>;
  hidden: string[];
  confirm: string[];
}

export function toolPolicy(config: Config["tools"]): ToolPolicy {
  return {
    direct: new Set(config.direct.length ? config.direct : DEFAULT_DIRECT),
    hidden: config.hidden.length ? config.hidden : DEFAULT_HIDDEN,
    confirm: config.confirm.length ? config.confirm : DEFAULT_CONFIRM,
  };
}

export function matchesName(patterns: readonly string[], name: string): boolean {
  return patterns.some((pattern) =>
    pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name,
  );
}

export interface FunctionTool {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict: false;
  defer_loading?: true;
}

export type BackendTool = FunctionTool | { type: "tool_search" };

/**
 * T3's tools as Responses functions: names, descriptions and schemas unchanged. `endCall: false`
 * leaves out the hang-up function, for turns, which have no call.
 */
export function backendTools(
  tools: readonly McpTool[],
  policy: ToolPolicy,
  options: { endCall?: boolean } = {},
): BackendTool[] {
  const out: BackendTool[] = [];
  let deferred = 0;
  for (const tool of tools) {
    if (matchesName(policy.hidden, tool.name) || tool.name === END_CALL) continue;
    const direct = policy.direct.has(tool.name);
    if (!direct) deferred += 1;
    out.push({
      type: "function",
      name: tool.name,
      description: tool.description ?? tool.title ?? tool.name,
      parameters: objectSchema(tool.inputSchema),
      strict: false,
      ...(direct ? {} : { defer_loading: true as const }),
    });
  }
  if (options.endCall ?? true)
    out.push({
      type: "function",
      name: END_CALL,
      description:
        "Hang up this voice call. Use it when the user wants to end the call, then say a very short goodbye.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      strict: false,
    });
  if (deferred > 0) out.push({ type: "tool_search" });
  return out;
}

function objectSchema(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema ?? {};
  return rest.type === "object" ? rest : { type: "object", properties: {}, ...rest };
}

/** Stable JSON: sorted keys, and `clientRequestId` dropped (it is random per attempt). */
export function canonicalArgs(args: Record<string, unknown>): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.keys(value)
          .filter((key) => key !== "clientRequestId")
          .sort()
          .map((key) => [key, sort((value as Record<string, unknown>)[key])]),
      );
    }
    return value;
  };
  return JSON.stringify(sort(args));
}

export function needsConfirmation(
  confirm: readonly string[],
  name: string,
  args: Record<string, unknown>,
): boolean {
  return confirm.some((entry) => {
    const [tool, action] = entry.split(":");
    if (tool !== name) return false;
    return action === undefined || args.action === action;
  });
}

/** What the backend sees as the function's output. */
export function formatResult(result: McpCallResult): { output: string; isError: boolean } {
  const isError = result.isError === true;
  let output: string;
  if (isError) {
    const text = resultText(result);
    let message = text;
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (typeof parsed.message === "string") message = parsed.message;
    } catch {
      // plain text error
    }
    output = JSON.stringify({ error: message || "The tool failed." });
  } else {
    output =
      result.structuredContent !== undefined
        ? JSON.stringify(result.structuredContent)
        : resultText(result);
  }
  return { output: truncate(output, OUTPUT_LIMIT), isError };
}

export function truncate(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let cut = limit;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1; // never split a surrogate pair
  return `${text.slice(0, cut)}…[truncated]`;
}

export interface ToolCall {
  callId: string;
  name: string;
  arguments: string;
}

/**
 * Decides when a confirm-listed call may run. The model cannot satisfy it by itself: a refused
 * call runs only after the user has been asked and has answered.
 */
export interface ConfirmGate {
  /** True once for a call that was refused and then answered by the user; the answer is used up. */
  confirmed(key: string): boolean;
  /** Records that this call was refused just now, so the user must be asked. */
  refused(key: string): void;
}

/**
 * The gate of a call. A refusal is answered when the voice spoke after it (asking) and the user then
 * began a new turn (answering). A late transcript of the request, or the model retrying, never counts.
 */
export class CallGate implements ConfirmGate {
  private readonly refusals = new Map<string, number>();
  private readonly answeredSince: (at: number) => boolean;
  private readonly now: () => number;

  /** `answeredSince(at)`: the voice asked after `at` (ms), then the user took a new turn. */
  constructor(answeredSince: (at: number) => boolean, now: () => number = Date.now) {
    this.answeredSince = answeredSince;
    this.now = now;
  }

  confirmed(key: string): boolean {
    const at = this.refusals.get(key);
    if (at === undefined || !this.answeredSince(at)) return false;
    this.refusals.delete(key);
    return true;
  }

  refused(key: string): void {
    this.refusals.set(key, this.now());
  }
}

/** How long the question a turn's reply asked waits for the request that answers it. */
export const TURN_REFUSAL_TTL_MS = 5 * 60_000;

/**
 * The gate of one device's turns. A call refused in turn T is confirmed only in the request that
 * answers T: the client names T in `answers`, the `turnId` of the reply it showed or spoke to the
 * user. And only if T's reply reached a client still connected, so that the question was asked.
 * The answering request uses T's refusals up whether or not it makes the call: after "No, leave
 * it", nothing confirms that call again. A request that answers nothing confirms nothing.
 */
export class TurnGate {
  /** What each turn refused, once its reply was delivered, by turn id. */
  private readonly questions = new Map<string, { keys: Set<string>; at: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** A turn begins, answering `answers` when the client named one of this device's turns. */
  begin(answers: string | undefined): TurnConfirm {
    for (const [turnId, question] of this.questions)
      if (this.now() - question.at > TURN_REFUSAL_TTL_MS) this.questions.delete(turnId);
    if (answers === undefined) return new TurnConfirm(new Set());
    const question = this.questions.get(answers);
    this.questions.delete(answers);
    return new TurnConfirm(new Set(question?.keys));
  }

  /** Turn `turnId`'s reply reached a client still connected: what it refused has been asked. */
  delivered(turnId: string, turn: TurnConfirm): void {
    if (turn.refusals.size)
      this.questions.set(turnId, { keys: new Set(turn.refusals), at: this.now() });
  }
}

/**
 * One turn's side of the gate: the calls its request may confirm, each once, and the calls it
 * refuses. Inside one turn only the model could have "answered", so a retry there is refused again.
 */
export class TurnConfirm implements ConfirmGate {
  readonly refusals = new Set<string>();
  private readonly answerable: Set<string>;

  constructor(answerable: Set<string>) {
    this.answerable = answerable;
  }

  confirmed(key: string): boolean {
    return this.answerable.delete(key);
  }

  refused(key: string): void {
    this.refusals.add(key);
  }
}

export interface ToolRunnerDeps {
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpCallResult>;
  gate: ConfirmGate;
  /** Hangs up the call. A turn has no call, so without it `end_call` is refused. */
  onEndCall?: () => void;
  onActivity: (name: string, state: "running" | "done" | "failed") => void;
  onResult?: (name: string, args: Record<string, unknown>, result: McpCallResult) => void;
  onAuthExpired: () => void;
}

/** Runs the backend's function calls against T3 Code, with the confirm gate in front. */
export class ToolRunner {
  private readonly policy: ToolPolicy;
  private readonly deps: ToolRunnerDeps;

  constructor(policy: ToolPolicy, deps: ToolRunnerDeps) {
    this.policy = policy;
    this.deps = deps;
  }

  async run(call: ToolCall): Promise<string> {
    let args: Record<string, unknown>;
    try {
      const parsed = call.arguments.trim() ? JSON.parse(call.arguments) : {};
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error("not an object");
      args = parsed as Record<string, unknown>;
    } catch {
      return JSON.stringify({ error: "The arguments were not a valid JSON object." });
    }

    if (call.name === END_CALL) {
      if (!this.deps.onEndCall) return JSON.stringify({ error: "There is no call to end." });
      this.deps.onEndCall();
      return "The call ends in a few seconds. Say a very short goodbye and nothing else.";
    }
    if (matchesName(this.policy.hidden, call.name)) {
      return JSON.stringify({ error: `${call.name} is not available to voice.` });
    }

    if (needsConfirmation(this.policy.confirm, call.name, args)) {
      const key = `${call.name} ${canonicalArgs(args)}`;
      if (!this.deps.gate.confirmed(key)) {
        this.deps.gate.refused(key);
        return JSON.stringify({
          confirmation_required: `${call.name}: ${summarizeArgs(args)}. Ask the user to confirm, and call it again with the same arguments only after they say yes.`,
        });
      }
    }

    this.deps.onActivity(call.name, "running");
    try {
      const result = await this.deps.callTool(call.name, args);
      const formatted = formatResult(result);
      this.deps.onActivity(call.name, formatted.isError ? "failed" : "done");
      if (!formatted.isError) this.deps.onResult?.(call.name, args, result);
      return formatted.output;
    } catch (error) {
      this.deps.onActivity(call.name, "failed");
      if (error instanceof T3AuthError) this.deps.onAuthExpired();
      const message =
        (error as Error).name === "TimeoutError"
          ? "T3 Code did not answer within 30 seconds."
          : (error as Error).message;
      return JSON.stringify({ error: message });
    }
  }
}

export function summarizeArgs(args: Record<string, unknown>): string {
  const parts = Object.entries(args)
    .filter(([key, value]) => key !== "clientRequestId" && value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
  return truncate(parts.join(", ") || "no arguments", 300);
}
