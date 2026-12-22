import { BASE_PROMPT_LIMIT } from "@hark/core/wire";
import { aimAtThread, ENTER_THREAD, LEAVE_THREAD, THREAD_TOOLS, withoutTarget } from "./focus.ts";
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
  "t3_environment_link",
  "t3_thread_handoff",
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
  "t3_thread_force_stop",
  "t3_mcp_server_update",
  "t3_project_delete",
  "pull_request_merge",
  "delete_scheduled_task",
  "t3_environment_unlink",
];

/** Hark handles these locally. A server cannot replace their schemas. */
const promptTools: McpTool[] = [
  {
    name: "hark_prompt_read",
    description: "Read Hark's shared custom base prompt and revision. Empty means default.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "hark_prompt_update",
    description:
      "Replace Hark's shared base prompt for future calls and voice messages. Read first. Preserve unrelated preferences. Empty string resets it. After explicit approval, pass only confirm=true to apply the pending edit.",
    inputSchema: {
      type: "object",
      properties: {
        base: { type: "string", maxLength: BASE_PROMPT_LIMIT },
        revision: { type: "string" },
        confirm: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
];

/**
 * Marked as writing because some of their actions do, but they also read, which a read-only sign-in
 * may do. T3 refuses it the actions that write.
 */
const READS_TOO = ["t3_thread_read", "t3_pending_request", "t3_queue", "t3_workflow"];

export function voiceTools(tools: McpTool[], access?: string | null): McpTool[] {
  return [
    ...promptTools,
    ...tools.filter(({ name, annotations }) => {
      if (name.startsWith("hark_")) return false;
      if (
        access !== "full-access" &&
        ["t3_mcp_server_update", "t3_environment_unlink"].includes(name)
      )
        return false;
      if (
        access === "read-only" &&
        !READS_TOO.includes(name) &&
        (annotations?.readOnlyHint === false || name === "t3_thread_force_stop")
      )
        return false;
      // These T3 tools require an agent inside a thread, even with full access.
      return !name.startsWith("pull_request_") && name !== "ci_logs" && name !== "ci_rerun";
    }),
  ];
}

export const END_CALL = "end_call";
/** How a proposed edit of the base prompt starts, as a confirm gate's key. */
const PROMPT_EDIT = "hark_prompt_update ";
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

const END_CALL_TOOL: FunctionTool = {
  type: "function",
  name: END_CALL,
  description:
    "Hang up this voice call. Use it when the user wants to end the call, then say a very short goodbye.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  strict: false,
};

const ENTER_THREAD_TOOL: FunctionTool = {
  type: "function",
  name: ENTER_THREAD,
  description:
    "Take this call into one thread: from then on the user talks with that thread alone, until they leave it. Use it when the user wants to go into a thread, not to pass on one message.",
  parameters: {
    type: "object",
    properties: { threadId: { type: "string" } },
    required: ["threadId"],
    additionalProperties: false,
  },
  strict: false,
};

const LEAVE_THREAD_TOOL: FunctionTool = {
  type: "function",
  name: LEAVE_THREAD,
  description:
    "Leave this thread and go back to all the user's threads. The call goes on. Use it when the user is done with this thread or wants something outside it.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  strict: false,
};

/**
 * T3's tools as Responses functions: names, descriptions and schemas unchanged. `inCall: false`
 * leaves out what acts on the call itself (hang up, enter a thread), for turns, which have none.
 */
export function backendTools(
  tools: readonly McpTool[],
  policy: ToolPolicy,
  options: { inCall?: boolean } = {},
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
  if (options.inCall ?? true) out.push(ENTER_THREAD_TOOL, END_CALL_TOOL);
  if (deferred > 0) out.push({ type: "tool_search" });
  return out;
}

/** The backend's tools inside a thread (`focus.ts`): T3's own, without the choice of the thread. */
export function threadTools(tools: readonly McpTool[], policy: ToolPolicy): BackendTool[] {
  const own = tools.filter(
    (tool) => THREAD_TOOLS.includes(tool.name) && !matchesName(policy.hidden, tool.name),
  );
  return [
    ...own.map((tool) => ({
      type: "function" as const,
      name: tool.name,
      description: `${tool.description ?? tool.title ?? tool.name}\nHere it always acts on the thread the call is inside.`,
      parameters: withoutTarget(objectSchema(tool.inputSchema)),
      strict: false as const,
    })),
    LEAVE_THREAD_TOOL,
    END_CALL_TOOL,
  ];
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
  if (name === "hark_prompt_update" || (name === "comment_on_issue" && args.audience === "public"))
    return true;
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
  pending(): Iterable<string>;
  /** True once for a call that was refused and then answered by the user; the answer is used up. */
  confirmed(key: string): boolean;
  /** Records that this call was refused just now, so the user must be asked. */
  refused(key: string): void;
}

/** Only the latest draft of the base prompt can be confirmed: it replaces the one before. */
function dropOlderDraft(
  refused: { keys(): Iterable<string>; delete(key: string): unknown },
  key: string,
) {
  if (!key.startsWith(PROMPT_EDIT)) return;
  for (const previous of refused.keys())
    if (previous.startsWith(PROMPT_EDIT)) refused.delete(previous);
}

interface Refusal {
  at: number;
  /** The voice took a turn since: the question was asked. */
  asked: boolean;
  /** When the user last spoke in answer to it. */
  answeredAt: number | null;
  /** The voice spoke after the answer, so the user's next turn is about something else. */
  settled: boolean;
}

/**
 * The gate of a call. A refusal is answered when the voice spoke after it (asking) and the user then
 * began a new turn (answering). A late transcript of the request, or the model retrying, never counts.
 * The answer holds while the user goes on ("yes", a pause, "go ahead") and while the voice
 * acknowledges it, which it often does before the backend acts. It is gone at the user's next turn
 * after that: an old "no" must not let the action through later.
 */
export class CallGate implements ConfirmGate {
  private readonly refusals = new Map<string, Refusal>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** The user or the voice began a turn. */
  turn(role: "user" | "assistant"): void {
    for (const [key, refusal] of this.refusals) {
      const answered = refusal.answeredAt !== null;
      if (role === "assistant") {
        if (answered) refusal.settled = true;
        else refusal.asked = true;
      } else if (refusal.settled) this.refusals.delete(key);
      else if (refusal.asked) refusal.answeredAt = this.now();
    }
  }

  pending() {
    return this.refusals.keys();
  }

  confirmed(key: string): boolean {
    const refusal = this.refusals.get(key);
    if (!refusal || refusal.answeredAt === null) return false;
    if (refusal.answeredAt - refusal.at > TURN_REFUSAL_TTL_MS) return false;
    if (this.now() - refusal.answeredAt > ANSWER_TTL_MS) return false;
    this.refusals.delete(key);
    return true;
  }

  refused(key: string): void {
    dropOlderDraft(this.refusals, key);
    this.refusals.set(key, { at: this.now(), asked: false, answeredAt: null, settled: false });
  }
}

/** How long after the user's answer in a call the backend may act on it. */
export const ANSWER_TTL_MS = 30_000;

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

  pending() {
    return this.answerable.keys();
  }

  confirmed(key: string): boolean {
    return this.answerable.delete(key);
  }

  refused(key: string): void {
    dropOlderDraft(this.refusals, key);
    this.refusals.add(key);
  }
}

export interface ToolRunnerDeps {
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpCallResult>;
  gate: ConfirmGate;
  /** Hangs up the call. A turn has no call, so without it `end_call` is refused. */
  onEndCall?: () => void;
  /**
   * Takes the call into a thread, or back out (`null`), and returns what the backend is told.
   * Refused in a turn, as above.
   */
  onMove?: (threadId: string | null) => Promise<string>;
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

  /** `inside`: the thread the call was in when the backend made this call, if it was in one. */
  /** `inside` is the thread the request is for; `now`, the one the call is in at this moment. */
  async run(
    call: ToolCall,
    inside: string | null = null,
    now: string | null = inside,
  ): Promise<string> {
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
    // It asks to leave a thread the user has left for another: they stay in that one.
    if (call.name === LEAVE_THREAD && inside !== null && now !== null && now !== inside)
      return JSON.stringify({
        left: true,
        next: "The user already left that thread, and is in another one. Say nothing about it.",
      });
    if (call.name === ENTER_THREAD || call.name === LEAVE_THREAD) return this.move(call.name, args);
    if (matchesName(this.policy.hidden, call.name)) {
      return JSON.stringify({ error: `${call.name} is not available to voice.` });
    }
    // Back among all threads, what is left of a request from inside one may well be about others,
    // as long as it says so.
    const beyond =
      inside !== null &&
      now === null &&
      (Boolean(args.threadId) || !THREAD_TOOLS.includes(call.name));
    if (inside !== null && !beyond) {
      const aimed = aimAtThread(call.name, args, inside);
      if ("error" in aimed) return JSON.stringify(aimed);
      args = aimed.args;
    } else if (now !== null && THREAD_TOOLS.includes(call.name) && !args.threadId) {
      // The user went into a thread while this request was under way. The tools the model now has
      // do not say which thread, and it may have meant another one.
      return JSON.stringify({
        error:
          "The call went into a thread after this request began, so nothing was done. Say so, and ask whether they want it in the thread they are in now.",
      });
    }

    // A watch reply has no model history of the previous tool arguments. Reuse the
    // exact proposal from this device's gate, never a regenerated approximation.
    const confirmingPrompt = call.name === "hark_prompt_update" && args.confirm === true;
    if (confirmingPrompt) {
      const pending = [...this.deps.gate.pending()].filter((key) => key.startsWith(PROMPT_EDIT));
      if (pending.length !== 1 || Object.keys(args).length !== 1)
        return JSON.stringify({
          error: "No unique pending prompt edit. Read the prompt and propose the change again.",
        });
      args = JSON.parse(pending[0]!.slice(PROMPT_EDIT.length));
    }

    if (
      call.name === "hark_prompt_update" &&
      (typeof args.base !== "string" ||
        args.base.length > BASE_PROMPT_LIMIT ||
        typeof args.revision !== "string")
    )
      return JSON.stringify({
        error: "Read the base prompt first. Provide its revision and up to 4000 characters.",
      });

    if (needsConfirmation(this.policy.confirm, call.name, args)) {
      const key = `${call.name} ${canonicalArgs(args)}`;
      if (
        (call.name === "hark_prompt_update" && !confirmingPrompt) ||
        !this.deps.gate.confirmed(key)
      ) {
        this.deps.gate.refused(key);
        return JSON.stringify({
          confirmation_required:
            call.name === "hark_prompt_update"
              ? "Summarize the change for all devices, including any removals. Ask for confirmation. Only after a clear yes call hark_prompt_update with just confirm=true."
              : `${call.name}: ${summarizeArgs(args)}. Ask the user to confirm, and call it again with the same arguments only after they say yes.`,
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
      return this.failed(call.name, error);
    }
  }

  private async move(name: string, args: Record<string, unknown>): Promise<string> {
    if (!this.deps.onMove) return JSON.stringify({ error: "There is no call to move." });
    const threadId = name === LEAVE_THREAD ? null : args.threadId;
    if (threadId !== null && (typeof threadId !== "string" || !threadId))
      return JSON.stringify({ error: "A threadId is required." });
    this.deps.onActivity(name, "running");
    try {
      const output = await this.deps.onMove(threadId);
      this.deps.onActivity(name, "done");
      return output;
    } catch (error) {
      return this.failed(name, error);
    }
  }

  private failed(name: string, error: unknown): string {
    this.deps.onActivity(name, "failed");
    if (error instanceof T3AuthError) this.deps.onAuthExpired();
    const message =
      (error as Error).name === "TimeoutError"
        ? "T3 Code did not answer within 30 seconds."
        : (error as Error).message;
    return JSON.stringify({ error: message });
  }
}

export function summarizeArgs(args: Record<string, unknown>): string {
  const parts = Object.entries(args)
    .filter(([key, value]) => key !== "clientRequestId" && value !== undefined && value !== null)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`);
  return truncate(parts.join(", ") || "no arguments", 300);
}
