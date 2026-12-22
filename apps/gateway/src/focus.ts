import type { ThreadFocus } from "@hark/core/wire";

/**
 * Being inside one thread. The call stays the same call; its backend is given other instructions
 * and only the tools below, which act on that thread and no other. The model never names the
 * thread: the gateway does, on every call.
 */

export const ENTER_THREAD = "hark_enter_thread";
export const LEAVE_THREAD = "hark_leave_thread";

/** What can be done to a thread from inside it. */
export const THREAD_TOOLS: readonly string[] = [
  "t3_thread_send",
  "t3_thread_read",
  "t3_pending_request",
  "t3_queue",
  "t3_thread_interrupt",
];

/** The arguments that say which thread. The gateway fills them in, so the model is not shown them. */
const TARGET: readonly string[] = ["threadId", "environmentId"];

/** A T3 tool's schema without the choice of the thread. */
export function withoutTarget(schema: Record<string, unknown>): Record<string, unknown> {
  const { properties, required, ...rest } = schema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return {
    ...rest,
    properties: Object.fromEntries(
      Object.entries(properties ?? {}).filter(([name]) => !TARGET.includes(name)),
    ),
    ...(required ? { required: required.filter((name) => !TARGET.includes(name)) } : {}),
  };
}

/**
 * The arguments of a call made inside a thread, aimed at that thread. A call that is not for it is
 * refused rather than redirected: a message must never land in a thread it was not meant for.
 */
export function aimAtThread(
  name: string,
  args: Record<string, unknown>,
  threadId: string,
): { args: Record<string, unknown> } | { error: string } {
  const elsewhere =
    !THREAD_TOOLS.includes(name) ||
    args.environmentId !== undefined ||
    (args.threadId !== undefined && args.threadId !== threadId);
  if (elsewhere)
    return {
      error: `The call is inside one thread, and this is outside it. Offer to leave the thread first (${LEAVE_THREAD}).`,
    };
  return { args: { ...args, threadId } };
}

/** What the backend is told once the call is inside a thread it asked to enter. */
export function enteredResult({ title, project, status, message }: ThreadFocus): string {
  return JSON.stringify({
    entered: { title, project, status, lastMessage: message },
    next: "The call is inside this thread. If the same request also held a message for it, send that now with t3_thread_send; going in is not a message. Then say in one or two short sentences which thread this is and where it stands.",
  });
}

/** The same, once it has left. */
export function leftResult(): string {
  return JSON.stringify({
    left: true,
    next: "The call goes on, about all the user's threads again: do not hang up. If the same request asked for something else, do it now. Otherwise say in a few words that they are back.",
  });
}

/** Where a thread stands, as the voice is told when the user enters it from an app. */
export function describeFocus({ title, project, status, message }: ThreadFocus): string {
  const state = {
    running: "it is working",
    needs_input: "it waits for the user's answer",
    needs_approval: "it waits for an approval, to be given in T3 Code",
    completed: "it is not working at the moment",
    failed: "its last run failed",
    interrupted: "it was stopped",
  }[status];
  const last = message
    ? ` ${status === "needs_input" ? "It asks" : "Its last message"}: ${message}`
    : "";
  return `It is "${title}"${project ? ` in ${project}` : ""}, and ${state}.${last}`;
}
