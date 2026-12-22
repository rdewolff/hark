import { log } from "./log.ts";
import type { StateStore } from "./state.ts";
import { type MilestoneEnvelope, T3AuthError, type T3Client } from "./t3.ts";
import { lastAssistantText, speakable, type Threads } from "./threads.ts";

export const MILESTONE_NAMES = [
  "thread.run_settled",
  "thread.needs_input",
  "thread.input_resolved",
  "pr.watch_wake",
] as const;

export interface MilestoneDeps {
  store: StateStore;
  threads: Threads;
  t3: () => T3Client;
  /** A function, so a config change takes effect without a restart. */
  announce: "mine" | "all" | (() => "mine" | "all");
  /** Says it in the call, or keeps it for the next one. */
  deliver: (text: string) => void;
  onAuthExpired: () => void;
  /** Overridable for tests. */
  backoff?: { baseMs: number; maxMs: number; authRetryMs: number };
}

/**
 * Follows T3's milestone events for the life of the gateway, so a thread that finishes while no
 * call is open is still reported at the next one.
 */
export class Milestones {
  private readonly abort = new AbortController();
  private readonly backoff: NonNullable<MilestoneDeps["backoff"]>;
  private running = false;

  private readonly deps: MilestoneDeps;

  constructor(deps: MilestoneDeps) {
    this.deps = deps;
    this.backoff = deps.backoff ?? { baseMs: 1_000, maxMs: 30_000, authRetryMs: 60_000 };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    for (const name of MILESTONE_NAMES) void this.follow(name);
  }

  stop(): void {
    this.running = false;
    this.abort.abort();
  }

  private async follow(name: string): Promise<void> {
    let delay = this.backoff.baseMs;
    while (this.running) {
      const openedAt = Date.now();
      try {
        await this.deps.t3().streamEvents(name, {
          cursor: this.deps.store.state.cursors[name] ?? null,
          signal: this.abort.signal,
          onActive: ({ truncated }) => {
            if (truncated) void this.deps.threads.reconcile().catch(() => {});
          },
          onEvent: (event) => this.handleSafely(event),
        });
        if (Date.now() - openedAt > 60_000) delay = this.backoff.baseMs;
      } catch (error) {
        if (!this.running) return;
        if (error instanceof T3AuthError) {
          log.warn(`${name}: ${error.message}`);
          this.deps.onAuthExpired();
          await this.sleep(this.backoff.authRetryMs);
          continue;
        }
        if (Date.now() - openedAt > 60_000) delay = this.backoff.baseMs;
        log.debug(`${name} stream ended: ${(error as Error).message}; retrying in ${delay} ms`);
      }
      await this.sleep(delay);
      delay = Math.min(delay * 2, this.backoff.maxMs);
    }
  }

  private sleep(ms: number): Promise<void> {
    const signal = this.abort.signal;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async handleSafely(event: MilestoneEnvelope): Promise<void> {
    try {
      await this.handle(event);
    } catch (error) {
      log.warn(
        `milestone ${event.data.type} for ${event.data.threadId}: ${(error as Error).message}`,
      );
    }
    // The cursor moves past an event even when reading the thread failed, so it is not retried forever.
    if (event.cursor) {
      this.deps.store.state.cursors[event.name] = event.cursor;
      this.deps.store.save();
    }
  }

  /** Exposed for tests. */
  async handle(event: MilestoneEnvelope): Promise<void> {
    const m = event.data;
    if (!m.threadId || m.isSubagentChild) return;
    const watched = this.deps.threads.get(m.threadId);
    if (!watched) {
      const announce =
        typeof this.deps.announce === "function" ? this.deps.announce() : this.deps.announce;
      if (announce !== "all" || m.parentThreadId !== null) return;
    }

    switch (m.type) {
      case "pr.watch_wake": {
        // Only interrupt for failures or the final result. T3 groups related PRs in one summary.
        if (m.outcome !== "failed" && !m.watchEnded) return;
        const summary = speakable(m.summary ?? "", 240);
        if (summary)
          this.deps.deliver(
            `Pull request update${watched ? ` for "${watched.title}"` : ""}: ${summary}`,
          );
        return;
      }
      case "thread.run_settled": {
        const status =
          m.outcome === "completed"
            ? "completed"
            : m.outcome === "failed"
              ? "failed"
              : "interrupted";
        if (status === "interrupted" && this.deps.threads.consumeSelfInterrupt(m.threadId)) {
          this.deps.threads.upsert(m.threadId, { status });
          return;
        }
        // The card settles first, so a failed read below can never leave it "running".
        let card = this.deps.threads.upsert(m.threadId, { status });
        let said: string | null = null;
        try {
          const { thread, items } = await this.deps.threads.read(m.threadId);
          card = this.deps.threads.upsert(m.threadId, {
            ...(thread.title ? { title: thread.title } : {}),
            project: await this.deps.threads.projectName(thread.projectId ?? m.projectId),
            link: thread.link ?? null,
          });
          said = lastAssistantText(items);
        } catch (error) {
          log.warn(`could not read thread ${m.threadId}: ${(error as Error).message}`);
        }
        const project = card.project;
        const where = `Thread "${card.title}"${project ? ` in ${project}` : ""}`;
        const text =
          status === "interrupted"
            ? `${where} was stopped.`
            : `${where} ${status === "completed" ? "completed" : "failed"}.${said ? ` Its last message: ${speakable(said)}` : ""}`;
        this.deps.deliver(text);
        return;
      }
      case "thread.needs_input": {
        const card = watched ?? (await this.deps.threads.describe(m.threadId));
        const title = card?.title ?? "A thread";
        const where = `Thread "${title}"${card?.project ? ` in ${card.project}` : ""}`;
        if (m.kind === "approval") {
          this.deps.threads.upsert(m.threadId, { status: "needs_approval" });
          this.deps.deliver(
            `${where} is waiting for an approval. It has to be approved in T3 Code.`,
          );
          return;
        }
        this.deps.threads.upsert(m.threadId, { status: "needs_input" });
        const question = m.requestId ? await this.question(m.threadId, m.requestId) : null;
        this.deps.deliver(
          question ? `${where} asks: ${question}` : `${where} has a question for you.`,
        );
        return;
      }
      case "thread.input_resolved": {
        if (watched && (watched.status === "needs_input" || watched.status === "needs_approval")) {
          this.deps.threads.upsert(m.threadId, { status: "running" });
        }
        return;
      }
      default:
        return;
    }
  }

  private async question(threadId: string, requestId: string): Promise<string | null> {
    try {
      const request = await this.deps.t3().read<{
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
}
