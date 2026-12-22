import type { CallPhase } from "./call.ts";
import type { CardStatus } from "./wire.ts";

/** Words shared by the web and mobile apps. */
export const STATUS_LABEL: Record<CardStatus, string> = {
  running: "Working",
  needs_input: "Awaiting Input",
  needs_approval: "Pending Approval",
  completed: "Completed",
  failed: "Failed",
  interrupted: "Stopped",
};

export const PHASE_LABEL: Record<CallPhase, string> = {
  connecting: "Connecting",
  standby: "Listening",
  listening: "Listening",
  speaking: "Speaking",
  working: "Working in T3 Code",
  closed: "Call ended",
};

const TOOL_LABELS: Record<string, string> = {
  hark_enter_thread: "Entering a thread",
  hark_leave_thread: "Leaving the thread",
  hark_prompt_read: "Reading your base prompt",
  hark_prompt_update: "Saving your base prompt",
  t3_thread_force_stop: "Force stopping a thread",
  t3_environment_links: "Checking linked machines",
  t3_mcp_servers_read: "Checking integrations",
  t3_thread_launch: "Starting a thread",
  t3_thread_send: "Messaging a thread",
  t3_thread_read: "Reading a thread",
  t3_thread_list: "Checking threads",
  t3_thread_search: "Searching threads",
  t3_thread_interrupt: "Stopping a thread",
  t3_queue: "Updating the queue",
  t3_pending_request: "Answering a question",
  t3_thread_configure: "Changing the model",
  t3_project_list: "Checking projects",
  orchestrator_capabilities: "Checking models",
  end_call: "Hanging up",
};

export function toolLabel(name: string): string {
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  if (name.startsWith("pull_request") || name.startsWith("ci_")) return "Working on a pull request";
  if (name.includes("issue")) return "Working on an issue";
  if (name.includes("schedule")) return "Working on a schedule";
  if (name.startsWith("t3_project")) return "Working on a project";
  return "Working in T3 Code";
}

export function relativeTime(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
