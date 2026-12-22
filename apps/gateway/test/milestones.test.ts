import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Hub } from "../src/hub.ts";
import { Milestones } from "../src/milestones.ts";
import { StateStore } from "../src/state.ts";
import { type Milestone, T3Client } from "../src/t3.ts";
import { lastAssistantText, speakable, Threads } from "../src/threads.ts";
import { type FakeT3, startFakeT3, textResult, TOKEN } from "./fakes.ts";

let t3: FakeT3;
let said: string[];
let threads: Threads;
let store: StateStore;

function milestones(announce: "mine" | "all" = "mine") {
  const client = new T3Client(t3.origin, TOKEN);
  return new Milestones({
    store,
    threads,
    t3: () => client,
    announce,
    deliver: (text) => said.push(text),
    onAuthExpired: () => {},
  });
}

const event = (data: Partial<Milestone>) => ({
  eventId: "e",
  name: data.type ?? "thread.run_settled",
  cursor: "",
  data: {
    id: "m",
    type: "thread.run_settled",
    occurredAt: "",
    projectId: "p1",
    threadId: "t1",
    parentThreadId: null,
    isSubagentChild: false,
    ...data,
  } as Milestone,
});

beforeEach(async () => {
  t3 = await startFakeT3();
  t3.handlers.t3_thread_read = () =>
    textResult({
      thread: {
        threadId: "t1",
        title: "Upgrade deps",
        projectId: "p1",
        link: "l",
        status: "completed",
      },
      items: [],
    });
  said = [];
  store = new StateStore(mkdtempSync(join(tmpdir(), "hark-m-")), { persist: false });
  const client = new T3Client(t3.origin, TOKEN);
  threads = new Threads(store, new Hub(), () => client);
});
afterEach(async () => {
  await t3.close();
});

describe("Milestones.handle", () => {
  it("does not re-read a remote launch on the local machine", async () => {
    await threads.onToolResult(
      "t3_thread_launch",
      { environmentId: "other" },
      textResult({ threadId: "t1" }),
    );
    expect(threads.list()).toEqual([]);
    expect(t3.calls).toEqual([]);
  });

  it("ignores threads it does not watch, and subagents", async () => {
    const m = milestones();
    await m.handle(event({ outcome: "completed" }));
    threads.upsert("t1", { title: "Upgrade deps" });
    await m.handle(event({ outcome: "completed", isSubagentChild: true }));
    expect(said).toEqual([]);
  });

  it("only announces actionable PR updates for watched threads", async () => {
    const m = milestones();
    const wake = {
      type: "pr.watch_wake",
      summary: "Checks failed. https://example.org",
      outcome: "failed",
    } as const;
    await m.handle(event(wake));
    threads.upsert("t1", { title: "Login", status: "completed" });
    await m.handle(event({ ...wake, outcome: "updated" }));
    await m.handle(event(wake));
    await m.handle(event({ ...wake, outcome: "completed", watchEnded: true, summary: "Merged." }));
    expect(said).toEqual([
      'Pull request update for "Login": Checks failed.',
      'Pull request update for "Login": Merged.',
    ]);
    expect(threads.get("t1")?.status).toBe("completed");
  });

  it("announces every top-level thread with announce: all", async () => {
    const m = milestones("all");
    await m.handle(event({ outcome: "completed", parentThreadId: "parent" }));
    await m.handle(event({ outcome: "completed" }));
    expect(said).toEqual(['Thread "Upgrade deps" in Website completed.']);
    expect(threads.get("t1")?.status).toBe("completed");
  });

  it("settles the card and still reports when the thread cannot be read", async () => {
    t3.handlers.t3_thread_read = () => textResult({ message: "T3 is busy" }, true);
    const m = milestones();
    threads.upsert("t1", { title: "Upgrade deps", project: "Website" });
    await m.handle(event({ outcome: "completed" }));
    expect(threads.get("t1")?.status).toBe("completed");
    expect(threads.hasRunning()).toBe(false);
    expect(said).toEqual(['Thread "Upgrade deps" in Website completed.']);
  });

  it("stays quiet about its own interrupts", async () => {
    const m = milestones();
    threads.upsert("t1", { title: "Upgrade deps" });
    threads.onToolResult(
      "t3_thread_interrupt",
      { threadId: "t1" },
      textResult({ threadId: "t1", runId: "r", status: "interrupt_requested" }),
    );
    await m.handle(event({ outcome: "interrupted" }));
    expect(said).toEqual([]);
    expect(threads.get("t1")?.status).toBe("interrupted");
    await m.handle(event({ outcome: "interrupted" }));
    expect(said).toEqual(['Thread "Upgrade deps" in Website was stopped.']);
  });

  it("reads out a thread's question with its options", async () => {
    t3.handlers.t3_pending_request = (args) =>
      textResult({
        requestId: args.requestId,
        questions: [
          {
            id: "q",
            header: "DB",
            question: "Which database?",
            options: [
              { label: "Postgres", description: "" },
              { label: "SQLite", description: "" },
            ],
          },
        ],
      });
    const m = milestones();
    threads.upsert("t1", { title: "Upgrade deps", project: "Website" });
    await m.handle(event({ type: "thread.needs_input", kind: "user_input", requestId: "r1" }));
    expect(said).toEqual([
      'Thread "Upgrade deps" in Website asks: Which database? Options: Postgres, SQLite.',
    ]);
    expect(threads.get("t1")?.status).toBe("needs_input");
    await m.handle(event({ type: "thread.input_resolved", kind: "user_input", requestId: "r1" }));
    expect(threads.get("t1")?.status).toBe("running");
  });

  it("says where an approval has to happen", async () => {
    const m = milestones();
    threads.upsert("t1", { title: "Upgrade deps", project: "Website" });
    await m.handle(event({ type: "thread.needs_input", kind: "approval", requestId: "r2" }));
    expect(said).toEqual([
      'Thread "Upgrade deps" in Website is waiting for an approval. It has to be approved in T3 Code.',
    ]);
    expect(threads.get("t1")?.status).toBe("needs_approval");
  });
});

describe("speakable", () => {
  it("strips markdown, code and links", () => {
    expect(
      speakable(
        "## Done\n- Updated [docs](https://x.y)\n```sh\nnpm i\n```\nRun `pnpm test` at https://ci.example",
      ),
    ).toBe("Done Updated docs (code omitted) Run pnpm test at");
  });

  it("cuts long text at a sentence", () => {
    const text = `${"First sentence here. ".repeat(10)}Tail`;
    expect(speakable(text, 100)).toMatch(/here\.…$/);
  });

  it("picks the newest assistant message", () => {
    expect(
      lastAssistantText([
        { position: 3, type: "assistant_message", text: "new" },
        { position: 1, type: "assistant_message", text: "old" },
        { position: 5, type: "user_message", text: "u" },
      ]),
    ).toBe("new");
    expect(lastAssistantText([])).toBeNull();
  });
});
