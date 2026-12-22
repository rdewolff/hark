import type { LiveEndpoint } from "./live.ts";
import { log } from "./log.ts";
import { respond, type ResponseItem } from "./openai.ts";
import { turnPrompt } from "./prompts.ts";
import type { Config, Turn } from "./state.ts";
import { speakable } from "./threads.ts";
import { type BackendTool, type ToolRunner, truncate } from "./tools.ts";

/**
 * The backend model run by the gateway itself, for a turn (`POST /v1/turns`): the model and
 * settings, tools and confirm gate a call's backend has, called through the Responses API.
 */

/** Model requests in one turn. */
export const MAX_STEPS = 8;

/** Said when the model ran out of steps or time; something may have run, so it says so. */
export const FALLBACK_REPLY =
  "I couldn't finish that in time. Ask me what's running to see whether part of it went through.";

/** Said when the model ended without a word. */
export const EMPTY_REPLY = "I don't have an answer to that. Try asking another way.";

/** A turn's reply is one to three sentences; anything far longer is cut for speech. */
const REPLY_CHARS = 1_200;
/** Each earlier turn in the context, as for a call's opening context. */
const HISTORY_TURN_CHARS = 600;

export interface TurnInputItem {
  role: "developer" | "user" | "assistant";
  content: string;
}

/** The context of a turn: the workspace summary, the recent conversation, then the request. */
export function turnInput(
  summary: string,
  history: readonly Turn[],
  request: string,
): TurnInputItem[] {
  return [
    { role: "developer", content: summary },
    ...history.map((turn) => ({
      role: turn.role,
      content: truncate(turn.text, HISTORY_TURN_CHARS),
    })),
    { role: "user", content: request },
  ];
}

export interface BrainDeps {
  endpoint: LiveEndpoint;
  config: Config;
  tools: BackendTool[];
  runner: ToolRunner;
  safetyId?: string;
  fetchImpl?: typeof fetch;
  /** When the answer must be ready (ms since the epoch). Past it, the fallback is said. */
  deadline: number;
  /** Runs after each round of tool results; throws to end the turn (T3's sign-in expired). */
  check?: () => void;
}

/**
 * Runs the model with T3's tools until it answers. `finished` is false when the fallback stands in
 * for an answer the model never gave.
 */
export async function answer(
  input: TurnInputItem[],
  deps: BrainDeps,
): Promise<{ reply: string; finished: boolean }> {
  const { backend, instructions } = deps.config;
  let next: unknown[] = input;
  let previous: string | undefined;
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const left = deps.deadline - Date.now();
    if (left <= 0) break;
    let result: { id: string; output: ResponseItem[] };
    try {
      result = await respond(
        deps.endpoint,
        {
          model: backend.model,
          instructions: turnPrompt(instructions.base, instructions.backend),
          reasoning: { effort: backend.reasoningEffort },
          tools: deps.tools,
          tool_choice: "auto",
          parallel_tool_calls: true,
          input: next,
          // The steps of one turn chain on the server, as in the evals.
          ...(previous ? { previous_response_id: previous } : {}),
          ...(backend.serviceTier === "auto" ? {} : { service_tier: backend.serviceTier }),
          ...(deps.safetyId ? { safety_identifier: deps.safetyId } : {}),
        },
        {
          signal: AbortSignal.timeout(left),
          ...(deps.safetyId ? { safetyId: deps.safetyId } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        },
      );
    } catch (error) {
      if ((error as Error).name === "TimeoutError") break;
      throw error;
    }
    previous = result.id;
    const calls = result.output.filter(
      (item): item is ResponseItem & { call_id: string; name: string; arguments?: string } =>
        item.type === "function_call" &&
        typeof item.call_id === "string" &&
        typeof item.name === "string",
    );
    if (!calls.length) {
      const reply = speakable(replyText(result.output), REPLY_CHARS);
      return reply ? { reply, finished: true } : { reply: EMPTY_REPLY, finished: false };
    }
    log.debug(`turn: ${calls.map((call) => call.name).join(", ")}`);
    // Calls of one step run together; past the deadline they finish on their own, unheard.
    const outputs = await beforeDeadline(
      Promise.all(
        calls.map((call) =>
          deps.runner.run({
            callId: call.call_id,
            name: call.name,
            arguments: typeof call.arguments === "string" ? call.arguments : "{}",
          }),
        ),
      ),
      deps.deadline,
    );
    if (!outputs) break;
    deps.check?.();
    next = calls.map((call, index) => ({
      type: "function_call_output",
      call_id: call.call_id,
      output: outputs[index],
    }));
  }
  return { reply: FALLBACK_REPLY, finished: false };
}

function replyText(output: readonly ResponseItem[]): string {
  return output
    .filter((item) => item.type === "message" && Array.isArray(item.content))
    .flatMap((item) =>
      (item.content as Array<{ type?: string; text?: unknown }>)
        .filter((part) => part.type === "output_text" && typeof part.text === "string")
        .map((part) => part.text as string),
    )
    .join(" ");
}

/**
 * The promise's value, or `undefined` once the deadline passes first. A failure before the
 * deadline is thrown; one after it is nobody's to handle, and is dropped.
 */
export async function beforeDeadline<T>(
  promise: Promise<T>,
  deadline: number,
): Promise<T | undefined> {
  promise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now()));
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}
