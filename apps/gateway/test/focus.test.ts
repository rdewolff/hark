import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { aimAtThread, THREAD_TOOLS } from "../src/focus.ts";
import { Gateway } from "../src/gateway.ts";
import type { HubEvent } from "../src/hub.ts";
import { ConfigSchema, CredentialStore } from "../src/state.ts";
import type { McpTool } from "../src/t3.ts";
import { type FunctionTool, threadTools, toolPolicy, voiceTools } from "../src/tools.ts";
import {
  type FakeOpenAI,
  type FakeT3,
  sleep,
  startFakeOpenAI,
  startFakeT3,
  textResult,
  TOKEN,
  waitFor,
} from "./fakes.ts";

const T3_TOOLS = JSON.parse(
  readFileSync(new URL("../../../evals/fixtures/t3-tools-0.1.16.json", import.meta.url), "utf8"),
) as McpTool[];

describe("the tools inside a thread", () => {
  const policy = toolPolicy({ direct: [], hidden: [], confirm: [] });
  const offered = (access: string) =>
    threadTools(voiceTools(T3_TOOLS, access), policy) as FunctionTool[];

  it("are T3's own for one thread, without the choice of the thread", () => {
    const tools = offered("auto");
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [...THREAD_TOOLS, "end_call", "hark_leave_thread"].sort(),
    );
    for (const tool of tools) {
      expect(Object.keys(tool.parameters.properties as object)).not.toContain("threadId");
      expect(Object.keys(tool.parameters.properties as object)).not.toContain("environmentId");
      expect(tool.parameters.required ?? []).not.toContain("threadId");
      expect(tool.defer_loading).toBeUndefined();
    }
    expect(tools.find((tool) => tool.name === "t3_thread_send")!.parameters.required).toEqual([
      "message",
    ]);
  });

  it("respect a read-only sign-in", () => {
    const names = offered("read-only").map((tool) => tool.name);
    expect(names).toContain("t3_thread_read");
    expect(names).toContain("hark_leave_thread");
    expect(names).not.toContain("t3_thread_send");
  });

  it("act on that thread only", () => {
    expect(aimAtThread("t3_thread_send", { message: "Hi" }, "t1")).toEqual({
      args: { message: "Hi", threadId: "t1" },
    });
    expect(aimAtThread("t3_thread_send", { message: "Hi", threadId: "t1" }, "t1")).toHaveProperty(
      "args",
    );
    for (const [name, args] of [
      ["t3_thread_send", { message: "Hi", threadId: "t2" }],
      ["t3_thread_send", { message: "Hi", environmentId: "other-machine" }],
      ["t3_thread_launch", { projectId: "p1" }],
    ] as const)
      expect(aimAtThread(name, args, "t1")).toHaveProperty("error");
  });
});

describe("a call inside a thread", () => {
  let openai: FakeOpenAI;
  let t3: FakeT3;
  let gateway: Gateway;
  let events: HubEvent[];
  let callId: string;
  let n: number;
  /** What T3 says of each thread. */
  let threads: Record<string, Record<string, unknown>>;

  const received = (type: string) => openai.received.filter((event) => event.type === type);
  const updates = () =>
    received("session.update").map(
      (event) =>
        (event.session as any).delegation.responses as { instructions: string; tools: any },
    );
  const said = () => received("session.commentary.append").map((event) => event.content as string);
  const outputs = () =>
    received("response.item.create").map((event) =>
      JSON.parse((event.item as { output: string }).output),
    );
  const sent = () => t3.calls.filter((call) => call.name === "t3_thread_send");
  const focus = () => gateway.snapshot().focus;

  /** One response of the backend, in the given delegation: a tool call, then its end. */
  const begin = (delegation: string) =>
    openai.emit({
      type: "response.event",
      event_id: `e${++n}`,
      delegation_id: delegation,
      event: { type: "response.created", response: { id: `r${n}` } },
    });
  const call = (delegation: string, name: string, args: Record<string, unknown> = {}) => {
    for (const event of [
      {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: `c${++n}`, name, arguments: JSON.stringify(args) },
      },
      { type: "response.completed" },
    ])
      openai.emit({
        type: "response.event",
        event_id: `e${++n}`,
        delegation_id: delegation,
        event,
      });
  };
  const respond = (delegation: string, name: string, args: Record<string, unknown> = {}) => {
    begin(delegation);
    call(delegation, name, args);
  };
  const settle = (threadId: string, outcome = "completed") =>
    gateway.milestones.handle({
      eventId: "e",
      name: "thread.run_settled",
      cursor: "",
      data: {
        id: "m",
        type: "thread.run_settled",
        occurredAt: "",
        threadId,
        projectId: "p1",
        parentThreadId: null,
        isSubagentChild: false,
        outcome,
      },
    } as never);

  beforeEach(async () => {
    n = 0;
    openai = await startFakeOpenAI();
    t3 = await startFakeT3();
    t3.tools = T3_TOOLS;
    threads = {
      t1: { title: "Fix the login bug", status: "completed", last: "Found it in **auth.ts**." },
      t2: { title: "Dark mode", status: "completed", last: "The toggle is in." },
    };
    t3.handlers.t3_thread_read = (args) => {
      const thread = threads[args.threadId as string];
      if (!thread) return textResult({ message: "Thread not found" }, true);
      const { last, ...shell } = thread;
      return textResult({
        thread: { threadId: args.threadId, projectId: "p1", link: "https://t3/x", ...shell },
        items: last ? [{ position: 1, type: "assistant_message", text: last }] : [],
      });
    };
    t3.handlers.t3_thread_send = (args) =>
      textResult({ threadId: args.threadId, status: "running" });
    const home = mkdtempSync(join(tmpdir(), "hark-focus-"));
    new CredentialStore(home).update((c) => ({
      ...c,
      openaiApiKey: "sk-test",
      t3: {
        origin: t3.origin,
        accessToken: TOKEN,
        expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        clientId: "c",
        access: "auto",
      },
    }));
    gateway = new Gateway({
      config: ConfigSchema.parse({
        live: { baseUrl: openai.baseUrl },
        t3Origin: t3.origin,
        announce: "all",
        instructions: { base: "Prefer French.", live: null, backend: "Use names." },
      }),
      home,
      env: {},
      callTiming: { goodbyeMs: 20, closeTimeoutMs: 400, reattachBaseMs: 10, moveMs: 150 },
    });
    events = [];
    gateway.hub.subscribe((event) => events.push(event));
    ({ callId } = await gateway.startCall("offer-sdp", "device-1"));
    await waitFor(() => openai.attachCount() === 1);
    openai.emit({ type: "session.started", event_id: "e_started" });
    await waitFor(() => events.some((e) => e.type === "call" && e.state === "standby"));
  });
  afterEach(async () => {
    await gateway.stop();
    await openai.close();
    await t3.close();
  });

  it("is entered by voice, talks with that thread alone, and is left by voice", async () => {
    expect(focus()).toBeNull();
    respond("d1", "hark_enter_thread", { threadId: "t1" });
    await waitFor(() => outputs().length === 1);
    expect(outputs()[0].entered).toEqual({
      title: "Fix the login bug",
      project: "Website",
      status: "completed",
      lastMessage: "Found it in auth.ts.",
    });
    expect(focus()).toMatchObject({ threadId: "t1", message: "Found it in auth.ts." });
    expect(events.at(-1)).toMatchObject({ type: "tool", name: "hark_enter_thread", state: "done" });
    // The voice is told the rules, in Hark's own words only; the backend reports the rest.
    expect(received("session.instructions.append")).toHaveLength(1);
    expect(received("session.instructions.append")[0]!.content).not.toContain("login");
    expect(said()).toEqual([]);
    const inside = updates()[0]!;
    expect(inside.instructions).toContain("one thread of T3 Code");
    expect(inside.instructions).toContain("Prefer French.\n\nUse names.");
    expect(inside.tools.map((tool: { name: string }) => tool.name)).toContain("t3_thread_send");
    expect(inside.tools.map((tool: { name: string }) => tool.name)).not.toContain("t3_thread_list");

    respond("d1", "t3_thread_send", { message: "Add a test" });
    await waitFor(() => sent().length === 1);
    expect(sent()[0]!.args).toEqual({ message: "Add a test", threadId: "t1" });

    respond("d1", "hark_leave_thread");
    await waitFor(() => outputs().length === 3);
    expect(outputs()[2]).toMatchObject({ left: true });
    expect(focus()).toBeNull();
    const back = updates()[1]!;
    expect(back.instructions).toContain("grouped by project");
    expect(back.tools.map((tool: { name?: string }) => tool.name)).toContain("t3_thread_launch");
    expect(gateway.snapshot().call).not.toBeNull();
  });

  it("is entered and left from the app, and the voice says so", async () => {
    await gateway.focusCall(callId, "t1");
    await waitFor(() => said().length === 1);
    expect(said()[0]).toBe(
      'The user opened a thread in the app, and the call is now inside it. It is "Fix the login bug" in Website, and it is not working at the moment. Its last message: Found it in auth.ts.',
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "focus",
        focus: expect.objectContaining({ threadId: "t1" }),
      }),
    );
    await gateway.focusCall(callId, null);
    await waitFor(() => said().length === 2);
    expect(said()[1]).toBe(
      "The user left the thread in the app: the call is back to all their threads.",
    );
    expect(events.at(-1)).toEqual({ type: "focus", focus: null });
    // Leaving again changes nothing.
    await gateway.focusCall(callId, null);
    expect(updates()).toHaveLength(2);
  });

  it("says the question a thread waits on as the call enters it", async () => {
    threads.t1 = {
      title: "Fix the login bug",
      status: "waiting",
      pendingRequestCount: 1,
      pendingQuestionRequestIds: ["q1"],
      last: "Let me check with you.",
    };
    t3.handlers.t3_pending_request = () =>
      textResult({
        questions: [
          { question: "Keep the old URL?", options: [{ label: "Yes" }, { label: "No" }] },
        ],
      });
    await gateway.focusCall(callId, "t1");
    await waitFor(() => said().length === 1);
    expect(said()[0]).toContain(
      "it waits for the user's answer. It asks: Keep the old URL? Options: Yes, No.",
    );
    expect(focus()).toMatchObject({ status: "needs_input" });
  });

  it("says what the thread answers, and keeps the other threads' news until the user leaves", async () => {
    await gateway.focusCall(callId, "t1");
    threads.t1!.last = "Added the test.";
    await settle("t1");
    await settle("t2", "failed");
    expect(said().at(-1)).toBe("The thread says: Added the test.");
    expect(focus()).toMatchObject({ message: "Added the test.", status: "completed" });
    expect(gateway.store.state.inbox.map((item) => item.text)).toEqual([
      'Thread "Dark mode" in Website failed. Its last message: The toggle is in.',
    ]);
    await gateway.focusCall(callId, null);
    await waitFor(() => said().length === 3);
    expect(said()[2]).toBe(
      'The user left the thread in the app: the call is back to all their threads. Meanwhile, in other threads: Thread "Dark mode" in Website failed. Its last message: The toggle is in.',
    );
    expect(gateway.store.state.inbox).toEqual([]);
  });

  it("keeps that news for the next call when the user hangs up inside", async () => {
    await gateway.focusCall(callId, "t1");
    await settle("t2");
    await gateway.endCall(callId);
    expect(focus()).toBeNull();
    expect(events.at(-1)).toEqual({ type: "focus", focus: null });
    expect(gateway.store.state.inbox).toHaveLength(1);
  });

  it("sends a message to the thread the user was in when they said it", async () => {
    await gateway.focusCall(callId, "t1");
    begin("d1");
    openai.emit({ type: "session.usage.updated", event_id: "u1", usage: { seconds: 7 } });
    await sleep(20);
    // They leave while the backend is still writing the message.
    await gateway.focusCall(callId, null);
    call("d1", "t3_thread_send", { message: "Ship it" });
    await waitFor(() => sent().length === 1);
    expect(sent()[0]!.args.threadId).toBe("t1");
  });

  it("refuses what is outside the thread", async () => {
    await gateway.focusCall(callId, "t1");
    respond("d1", "t3_thread_send", { threadId: "t2", message: "Wrong place" });
    respond("d2", "t3_thread_launch", { projectId: "p1", message: "New" });
    await waitFor(() => outputs().length === 2);
    for (const output of outputs()) expect(output.error).toContain("inside one thread");
    expect(sent()).toEqual([]);
  });

  it("stays among all threads when a thread cannot be entered", async () => {
    await expect(gateway.focusCall(callId, "gone")).rejects.toMatchObject({ code: "not_found" });
    threads.t3 = { title: "Helper", status: "running", parentThreadId: "t1" };
    await expect(gateway.focusCall(callId, "t3")).rejects.toMatchObject({ code: "bad_request" });
    await expect(gateway.focusCall("other", "t1")).rejects.toMatchObject({ code: "not_found" });
    expect(updates()).toEqual([]);
    expect(focus()).toBeNull();
    expect(gateway.threads.get("t3")).toBeUndefined();
  });

  it("puts the settings back when OpenAI does not take the new ones", async () => {
    openai.autoUpdate = false;
    await expect(gateway.focusCall(callId, "t1")).rejects.toMatchObject({ code: "move_failed" });
    expect(focus()).toBeNull();
    await waitFor(() => updates().length === 2);
    expect(updates()[1]!.instructions).toContain("grouped by project");
    const refused = gateway.focusCall(callId, "t1");
    const move = await waitFor(() => received("session.update")[2]);
    openai.emit({
      type: "error",
      event_id: "x1",
      error: { code: "invalid", message: "no", client_event_id: move.event_id },
    });
    await expect(refused).rejects.toMatchObject({ code: "move_failed" });
    openai.autoUpdate = true;
    await gateway.focusCall(callId, "t1");
    expect(focus()).toMatchObject({ threadId: "t1" });
  });

  it("goes back to all threads when OpenAI refuses the settings afterwards", async () => {
    await gateway.focusCall(callId, "t1");
    openai.emit({
      type: "error",
      event_id: "x1",
      error: {
        code: "responses_validation_failed",
        message: "bad tool",
        client_event_id: received("session.update")[0]!.event_id,
      },
    });
    await waitFor(() => focus() === null);
    expect(events.some((e) => e.type === "notice" && e.level === "error")).toBe(true);
    // The call itself goes on, even this early.
    expect(gateway.snapshot().call?.state).toBe("standby");
    expect(updates().at(-1)!.instructions).toContain("grouped by project");
  });

  it("starts the next call among all threads", async () => {
    await gateway.focusCall(callId, "t1");
    await gateway.startCall("offer-2", "device-2");
    expect(focus()).toBeNull();
  });
});
