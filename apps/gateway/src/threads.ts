import type { Hub } from "./hub.ts";
import { log } from "./log.ts";
import type { CardStatus, StateStore, ThreadCard } from "./state.ts";
import type { McpCallResult, T3Client } from "./t3.ts";

/** A T3 run or thread status as a card status; `null` when it says nothing new. */
export function cardStatus(status: unknown): CardStatus | null {
  switch (status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return "interrupted";
    default:
      return null;
  }
}

/** Where a thread just read stands, what it waits on included. An idle one has done its work. */
export function threadStatus(thread: ThreadShell): CardStatus {
  if (thread.pendingQuestionRequestIds?.length) return "needs_input";
  if (thread.pendingRequestCount) return "needs_approval";
  return cardStatus(thread.status) ?? "completed";
}

export interface ThreadShell {
  threadId: string;
  projectId?: string | null;
  title?: string | null;
  link?: string | null;
  status?: string | null;
  /** Set on a sub-agent's thread. */
  parentThreadId?: string | null;
  /** Questions and approvals it waits on, and which of them are questions. */
  pendingRequestCount?: number;
  pendingQuestionRequestIds?: string[];
}

export interface ThreadItem {
  position: number;
  type: string;
  text?: string | null;
}

const LIST_LIMIT = 30;
/** Our own interrupts are not announced back to the user. */
const SELF_INTERRUPT_MS = 5 * 60_000;

/** The threads a voice call started or messaged, shown as cards and announced when they settle. */
export class Threads {
  private readonly projects = new Map<string, string>();
  private readonly selfInterrupts = new Map<string, number>();
  private projectsLoadedAt = 0;
  private readonly store: StateStore;
  private readonly hub: Hub;
  private readonly t3: () => T3Client;

  constructor(store: StateStore, hub: Hub, t3: () => T3Client) {
    this.store = store;
    this.hub = hub;
    this.t3 = t3;
  }

  list(): ThreadCard[] {
    return Object.values(this.store.state.watch)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, LIST_LIMIT);
  }

  get(threadId: string): ThreadCard | undefined {
    return this.store.state.watch[threadId];
  }

  hasRunning(): boolean {
    return Object.values(this.store.state.watch).some((card) => card.status === "running");
  }

  upsert(threadId: string, patch: Partial<Omit<ThreadCard, "threadId">>): ThreadCard {
    const existing = this.store.state.watch[threadId];
    const card: ThreadCard = {
      threadId,
      title: patch.title ?? existing?.title ?? "Untitled thread",
      project: patch.project !== undefined ? patch.project : (existing?.project ?? null),
      link: patch.link !== undefined ? patch.link : (existing?.link ?? null),
      status: patch.status ?? existing?.status ?? "running",
      updatedAt: new Date().toISOString(),
    };
    this.store.state.watch[threadId] = card;
    this.store.save();
    this.hub.emit({ type: "threads", threads: this.list() });
    return card;
  }

  async refreshProjects(force = false): Promise<void> {
    if (!force && Date.now() - this.projectsLoadedAt < 60_000) return;
    const page = await this.t3().read<{ projects?: Array<{ id: string; title: string }> }>(
      "t3_project_list",
      {},
    );
    this.projects.clear();
    for (const project of page.projects ?? []) this.projects.set(project.id, project.title);
    this.projectsLoadedAt = Date.now();
  }

  projectNames(): string[] {
    return [...this.projects.values()];
  }

  async projectName(projectId: string | null | undefined): Promise<string | null> {
    if (!projectId) return null;
    if (!this.projects.has(projectId)) await this.refreshProjects(true).catch(() => {});
    return this.projects.get(projectId) ?? null;
  }

  /** Reads a thread's shell and newest items. */
  async read(threadId: string, limit = 4): Promise<{ thread: ThreadShell; items: ThreadItem[] }> {
    const result = await this.t3().read<{ thread: ThreadShell; items?: ThreadItem[] }>(
      "t3_thread_read",
      {
        threadId,
        limit,
        maxCharsPerItem: 1_500,
      },
    );
    return { thread: result.thread, items: result.items ?? [] };
  }

  /** What a thread asks the user, options included, made fit to be spoken. */
  async question(threadId: string, requestId: string): Promise<string | null> {
    try {
      const request = await this.t3().read<{
        questions?: Array<{ question: string; options?: Array<{ label: string }> }>;
      }>("t3_pending_request", { action: "read", threadId, requestId });
      const parts = (request.questions ?? []).slice(0, 3).map((q) => {
        const options = (q.options ?? []).map((option) => option.label).slice(0, 6);
        return `${q.question.trim()}${options.length ? ` Options: ${options.join(", ")}.` : ""}`;
      });
      return parts.length ? speakable(parts.join(" "), 1_000) : null;
    } catch (error) {
      log.warn(`could not read the question in ${threadId}: ${(error as Error).message}`);
      return null;
    }
  }

  /** Fills in title, project and link from T3. */
  async describe(threadId: string, status?: CardStatus | null): Promise<ThreadCard | undefined> {
    try {
      const { thread } = await this.read(threadId, 1);
      return this.upsert(threadId, {
        ...(thread.title ? { title: thread.title } : {}),
        project: await this.projectName(thread.projectId),
        link: thread.link ?? null,
        ...(status
          ? { status }
          : cardStatus(thread.status)
            ? { status: cardStatus(thread.status)! }
            : {}),
      });
    } catch (error) {
      log.warn(`could not read thread ${threadId}: ${(error as Error).message}`);
      return this.get(threadId);
    }
  }

  /**
   * Watches threads the voice started or messaged, and remembers its own interrupts. Returns the
   * card's refresh from T3 when there is one, for a caller that wants the title before it answers.
   */
  onToolResult(
    name: string,
    args: Record<string, unknown>,
    result: McpCallResult,
  ): Promise<unknown> | undefined {
    // The local event stream cannot settle remote runs. Never look up a remote
    // id on this machine or leave a phantom running card in the local inbox.
    if (args.environmentId) return undefined;
    const data = (result.structuredContent ?? {}) as Record<string, unknown>;
    const threadId =
      typeof data.threadId === "string"
        ? data.threadId
        : typeof args.threadId === "string"
          ? args.threadId
          : null;
    if (!threadId) return undefined;
    if (name === "watch_pull_request") return this.describe(threadId);
    if (name === "t3_thread_launch" || name === "t3_thread_send") {
      this.upsert(threadId, {
        status: cardStatus(data.status) ?? "running",
        ...(typeof args.title === "string" && !this.get(threadId) ? { title: args.title } : {}),
        ...(typeof data.link === "string" ? { link: data.link } : {}),
      });
      return this.describe(threadId, cardStatus(data.status) ?? "running");
    }
    if (
      (name === "t3_thread_interrupt" || name === "t3_thread_force_stop") &&
      data.status !== "no_active_run"
    )
      this.selfInterrupts.set(threadId, Date.now());
    return undefined;
  }

  consumeSelfInterrupt(threadId: string): boolean {
    const at = this.selfInterrupts.get(threadId);
    this.selfInterrupts.delete(threadId);
    return at !== undefined && Date.now() - at < SELF_INTERRUPT_MS;
  }

  /** After missed milestones, re-reads every card that was not settled. */
  async reconcile(): Promise<void> {
    const open = Object.values(this.store.state.watch).filter(
      (card) =>
        card.status !== "completed" && card.status !== "failed" && card.status !== "interrupted",
    );
    await Promise.all(open.map((card) => this.describe(card.threadId)));
  }
}

/** Agent text made fit to be spoken: no code blocks, links or markdown noise. */
export function speakable(text: string, limit = 1_200): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " (code omitted) ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= limit) return cleaned;
  const cut = cleaned.slice(0, limit);
  const sentence = cut.lastIndexOf(". ");
  return `${sentence > limit / 2 ? cut.slice(0, sentence + 1) : cut}…`;
}

export function lastAssistantText(items: readonly ThreadItem[]): string | null {
  const messages = items.filter((item) => item.type === "assistant_message" && item.text?.trim());
  messages.sort((a, b) => a.position - b.position);
  return messages.at(-1)?.text ?? null;
}
