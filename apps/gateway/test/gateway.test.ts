import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { Gateway, GatewayError } from "../src/gateway.ts";
import type { HubEvent } from "../src/hub.ts";
import { ConfigSchema, CredentialStore } from "../src/state.ts";
import {
  type FakeOpenAI,
  type FakeT3,
  startFakeOpenAI,
  startFakeT3,
  textResult,
  TOKEN,
  waitFor,
} from "./fakes.ts";

let openai: FakeOpenAI;
let t3: FakeT3;
let gateway: Gateway;
let events: HubEvent[];
let home: string;

function makeGateway(overrides: Record<string, unknown> = {}): Gateway {
  const config = ConfigSchema.parse({
    live: { baseUrl: openai.baseUrl },
    t3Origin: t3.origin,
    ...overrides,
  });
  const g = new Gateway({
    config,
    home,
    env: {},
    callTiming: { goodbyeMs: 20, closeTimeoutMs: 400, reattachBaseMs: 10 },
  });
  g.hub.subscribe((event) => events.push(event));
  return g;
}

beforeEach(async () => {
  openai = await startFakeOpenAI();
  t3 = await startFakeT3();
  home = mkdtempSync(join(tmpdir(), "hark-gw-"));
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
  events = [];
  gateway = makeGateway();
});

afterEach(async () => {
  await gateway.stop();
  await openai.close();
  await t3.close();
});

const received = (type: string) => openai.received.filter((event) => event.type === type);
const callsTo = (name: string) => t3.calls.filter((call) => call.name === name);

async function startedCall() {
  const call = await gateway.startCall("offer-sdp", "device-1");
  await waitFor(() => openai.attachCount() === 1);
  openai.emit({ type: "session.started", event_id: "e_started" });
  await waitFor(() => events.some((e) => e.type === "call" && e.state === "standby"));
  return call;
}

describe("starting a call", () => {
  it("includes the saved base prompt in both parts of the next call", async () => {
    gateway.setConfig(
      ConfigSchema.parse({
        ...gateway.config,
        instructions: { base: "Prefer French.", live: "Speak slowly.", backend: "Use names." },
      }),
    );
    await gateway.startCall("offer-sdp", "device-1");
    const session = openai.sessions[0]!.body.session as Record<string, any>;
    expect(session.instructions).toContain("Delegation policy:");
    expect(session.instructions).toContain("Prefer French.\n\nSpeak slowly.");
    expect(session.delegation.responses.instructions).toContain("Prefer French.\n\nUse names.");
  });

  it("creates the session with T3's tools, the prompts and a workspace summary", async () => {
    const call = await gateway.startCall("offer-sdp", "device-1");
    expect(call.sdp).toBe("answer-for-live_1");
    const { body, headers } = openai.sessions[0]!;
    expect(headers["openai-safety-identifier"]).toMatch(/^[0-9a-f]{64}$/);
    const session = body.session as Record<string, any>;
    expect(body.transport).toEqual({ type: "webrtc", sdp: "offer-sdp" });
    expect(session.model).toBe("gpt-live-1.1");
    expect(session.wake_policy).toEqual({ type: "speech" });
    expect(session.instructions).toContain("Delegation policy:");
    expect(session.delegation.type).toBe("responses");
    expect(session.delegation.responses.model).toBe("gpt-6-luna");
    const names = session.delegation.responses.tools.map(
      (tool: { name?: string; type: string }) => tool.name ?? tool.type,
    );
    expect(names).toContain("t3_thread_launch");
    expect(names).toContain("end_call");
    expect(names).toContain("hark_prompt_read");
    expect(names).toContain("hark_prompt_update");
    expect(names).toContain("tool_search");
    expect(names).not.toContain("delegate_task");
    expect(session.input[0].role).toBe("developer");
    expect(session.input[0].content[0].text).toContain("Website");
  });

  it("maps failures to error codes", async () => {
    openai.createStatus = 429;
    await expect(gateway.startCall("offer", "d")).rejects.toMatchObject({ code: "openai_quota" });
    openai.createStatus = 403;
    await expect(gateway.startCall("offer", "d")).rejects.toMatchObject({ code: "live_rejected" });
    t3.status = 401;
    await expect(gateway.startCall("offer", "d")).rejects.toMatchObject({
      code: "t3_auth_expired",
    });
    await t3.close();
    await expect(gateway.startCall("offer", "d")).rejects.toMatchObject({ code: "t3_unreachable" });
    t3 = await startFakeT3();
  });

  it("needs an OpenAI key", async () => {
    new CredentialStore(home).update((c) => ({ ...c, openaiApiKey: null }));
    await expect(gateway.startCall("offer", "d")).rejects.toBeInstanceOf(GatewayError);
  });
});

describe("function calls", () => {
  it("runs calls of one response in parallel, then answers all and continues once", async () => {
    await startedCall();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    t3.handlers.t3_thread_list = async () => {
      await gate;
      return textResult({ threads: [] });
    };
    openai.emit({
      type: "response.event",
      event_id: "e1",
      delegation_id: "d1",
      event: { type: "response.created", response: { id: "r1" } },
    });
    openai.emit({
      type: "response.event",
      event_id: "e2",
      delegation_id: "d1",
      event: {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "c1", name: "t3_thread_list", arguments: "{}" },
      },
    });
    openai.emit({
      type: "response.event",
      event_id: "e3",
      delegation_id: "d1",
      event: {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "c2", name: "t3_project_list", arguments: "{}" },
      },
    });
    openai.emit({
      type: "response.event",
      event_id: "e4",
      delegation_id: "d1",
      event: { type: "response.completed", response: { id: "r1" } },
    });
    // Both started before either finished.
    await waitFor(
      () => callsTo("t3_thread_list").length === 1 && callsTo("t3_project_list").length === 2,
    );
    expect(received("response.create")).toHaveLength(0);
    release();
    await waitFor(() => received("response.create").length === 1);
    const outputs = received("response.item.create").map(
      (event) => event.item as { call_id: string; output: string },
    );
    expect(outputs.map((o) => o.call_id).sort()).toEqual(["c1", "c2"]);
    expect(outputs.find((o) => o.call_id === "c2")!.output).toContain("Website");
    const order = openai.received.map((event) => event.type);
    expect(order.lastIndexOf("response.item.create")).toBeLessThan(
      order.indexOf("response.create"),
    );
    expect(
      events.filter((e) => e.type === "tool").map((e) => (e as { state: string }).state),
    ).toEqual(["running", "running", "done", "done"]);
  });

  it("runs a replayed event once after the sideband reattaches", async () => {
    await startedCall();
    const call = {
      type: "response.event",
      event_id: "dup",
      delegation_id: "d1",
      event: {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "c1", name: "t3_thread_list", arguments: "{}" },
      },
    };
    t3.handlers.t3_thread_list = () => textResult({ threads: [] });
    openai.emit(call);
    await waitFor(() => callsTo("t3_thread_list").length === 1);
    openai.dropSocket();
    await waitFor(() => openai.attachCount() === 2);
    openai.emit(call); // the 3-second replay
    openai.emit({
      type: "response.event",
      event_id: "done",
      delegation_id: "d1",
      event: { type: "response.completed" },
    });
    await waitFor(() => received("response.create").length === 1);
    expect(callsTo("t3_thread_list")).toHaveLength(1);
    expect(received("response.item.create")).toHaveLength(1);
  });

  it("acts on a yes the voice acknowledged before the backend called again", async () => {
    await startedCall();
    t3.handlers.t3_project_delete = () => textResult({ deleted: true });
    let n = 0;
    const say = (role: "input" | "output", delta: string) =>
      openai.emit({ type: `session.${role}_transcript.delta`, event_id: `t${++n}`, delta });
    const ask = (callId: string) => {
      for (const event of [
        {
          type: "response.output_item.done",
          item: {
            type: "function_call",
            call_id: callId,
            name: "t3_project_delete",
            arguments: '{"projectId":"p1"}',
          },
        },
        { type: "response.completed" },
      ])
        openai.emit({ type: "response.event", event_id: `r${++n}`, delegation_id: callId, event });
    };
    say("input", "Delete the Website project");
    ask("c1");
    await waitFor(() => received("response.create").length === 1);
    say("output", "Delete Website for good?");
    say("input", "Yes");
    say("output", "Okay.");
    ask("c2");
    await waitFor(() => callsTo("t3_project_delete").length === 1);
  });

  it("watches threads the voice launches", async () => {
    await startedCall();
    t3.handlers.t3_thread_launch = () =>
      textResult({
        threadId: "t1",
        link: "https://app.t3.codes/threads/x/t1",
        projectId: "p1",
        runId: "r",
        status: "starting",
      });
    t3.handlers.t3_thread_read = () =>
      textResult({
        thread: {
          threadId: "t1",
          title: "Add a hello file",
          projectId: "p1",
          link: "https://app.t3.codes/threads/x/t1",
          status: "running",
        },
        items: [],
      });
    openai.emit({
      type: "response.event",
      event_id: "l1",
      delegation_id: "d1",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "c1",
          name: "t3_thread_launch",
          arguments: '{"projectId":"p1","message":"Add hello.txt","title":"Hello"}',
        },
      },
    });
    await waitFor(() => gateway.threads.get("t1")?.title === "Add a hello file");
    expect(gateway.threads.get("t1")).toMatchObject({ status: "running", project: "Website" });
    expect(events.some((e) => e.type === "threads")).toBe(true);
  });
});

describe("milestones", () => {
  beforeEach(() => {
    t3.handlers.t3_thread_read = () =>
      textResult({
        thread: {
          threadId: "t1",
          title: "Fix the login bug",
          projectId: "p1",
          link: "https://app.t3.codes/t1",
          status: "completed",
        },
        items: [
          { position: 0, type: "user_message", text: "Fix it" },
          {
            position: 4,
            type: "assistant_message",
            text: "Fixed the **login** bug. See `auth.ts`.\n```ts\ncode\n```",
          },
          { position: 2, type: "assistant_message", text: "Looking." },
        ],
      });
  });

  it("announces a watched thread's result during a call", async () => {
    gateway.start();
    await startedCall();
    gateway.threads.upsert("t1", { title: "Fix the login bug", status: "running" });
    await waitFor(() => t3.streams.get("thread.run_settled")?.length);
    t3.push(
      "thread.run_settled",
      {
        id: "m1",
        type: "thread.run_settled",
        threadId: "t1",
        projectId: "p1",
        parentThreadId: null,
        isSubagentChild: false,
        outcome: "completed",
      },
      "boot.7",
    );
    const said = await waitFor(() => received("session.commentary.append")[0]);
    expect(said.delegation_id).toBeNull();
    expect(said.content).toBe(
      'Thread "Fix the login bug" in Website completed. Its last message: Fixed the login bug. See auth.ts. (code omitted)',
    );
    expect(gateway.threads.get("t1")!.status).toBe("completed");
    await waitFor(() => gateway.store.state.cursors["thread.run_settled"] === "boot.7");
  });

  it("keeps results for the next call when none is open, then clears them once it starts", async () => {
    gateway.start();
    gateway.threads.upsert("t1", { title: "Fix the login bug", status: "running" });
    await waitFor(() => t3.streams.get("thread.run_settled")?.length);
    t3.push(
      "thread.run_settled",
      {
        id: "m1",
        type: "thread.run_settled",
        threadId: "t1",
        projectId: "p1",
        parentThreadId: null,
        isSubagentChild: false,
        outcome: "failed",
      },
      "boot.8",
    );
    await waitFor(() => gateway.store.state.inbox.length === 1);
    expect(gateway.store.state.inbox[0]!.text).toMatch(
      /^Thread "Fix the login bug" in Website failed\./,
    );
    await gateway.startCall("offer", "d");
    const seed = (
      openai.sessions[0]!.body.session as { input: Array<{ content: Array<{ text: string }> }> }
    ).input[0]!.content[0]!.text;
    expect(seed).toContain("While the user was away");
    expect(seed).toContain("failed");
    await waitFor(() => openai.attachCount() === 1);
    openai.emit({ type: "session.started", event_id: "s" });
    await waitFor(() => gateway.store.state.inbox.length === 0);
  });

  it("says results that arrive while the call is connecting once it starts", async () => {
    gateway.start();
    gateway.threads.upsert("t1", { title: "Fix the login bug", status: "running" });
    await waitFor(() => t3.streams.get("thread.run_settled")?.length);
    await gateway.startCall("offer", "d");
    // Connecting: the result goes to the inbox, after the opening context was built.
    t3.push(
      "thread.run_settled",
      {
        id: "m2",
        type: "thread.run_settled",
        threadId: "t1",
        projectId: "p1",
        parentThreadId: null,
        isSubagentChild: false,
        outcome: "completed",
      },
      "boot.20",
    );
    await waitFor(() => gateway.store.state.inbox.length === 1);
    await waitFor(() => openai.attachCount() === 1);
    openai.emit({ type: "session.started", event_id: "s2" });
    const said = await waitFor(() => received("session.commentary.append")[0]);
    expect(said.content).toMatch(/^Thread "Fix the login bug" in Website completed\./);
    expect(gateway.store.state.inbox).toHaveLength(0);
  });

  it("resumes from the saved cursor after the stream drops", async () => {
    gateway.start();
    await waitFor(() => t3.streams.get("thread.run_settled")?.length);
    gateway.threads.upsert("t1", { title: "T", status: "running" });
    t3.push(
      "thread.run_settled",
      {
        id: "m1",
        type: "thread.run_settled",
        threadId: "t1",
        projectId: "p1",
        parentThreadId: null,
        isSubagentChild: false,
        outcome: "completed",
      },
      "boot.9",
    );
    await waitFor(() => gateway.store.state.cursors["thread.run_settled"] === "boot.9");
    t3.endStreams();
    await waitFor(() => t3.streams.get("thread.run_settled")?.[0]?.cursor === "boot.9", 5_000);
  });
});

describe("during a call", () => {
  it("sends typed text to the backend and the voice", async () => {
    const { callId } = await startedCall();
    gateway.sendText(callId, "  Use the staging branch  ");
    await waitFor(() => received("response.create").length === 1);
    expect(received("session.thinking.append")[0]!.content).toBe(
      "The user typed in the app: Use the staging branch",
    );
    expect(received("response.item.create")[0]!.item).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "Use the staging branch" }],
    });
    expect(gateway.store.state.turns.at(-1)).toMatchObject({
      role: "user",
      text: "Use the staging branch",
    });
    expect(() => gateway.sendText("other", "x")).toThrow(/No such call/);
  });

  it("hangs up after end_call and records confirmed usage", async () => {
    await startedCall();
    openai.emit({
      type: "response.event",
      event_id: "x1",
      delegation_id: "d1",
      event: {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "c1", name: "end_call", arguments: "{}" },
      },
    });
    await waitFor(() => received("session.close").length === 1);
    await waitFor(() => gateway.store.state.usage.length === 1);
    expect(gateway.store.state.usage[0]).toMatchObject({
      seconds: 42,
      reason: "close_requested",
      confirmed: true,
    });
    expect(gateway.snapshot().call).toBeNull();
    expect(events.at(-1)).toMatchObject({ type: "call", state: "closed", seconds: 42 });
  });

  it("records turns from transcripts", async () => {
    const { callId } = await startedCall();
    openai.emit({
      type: "session.input_transcript.delta",
      event_id: "i1",
      delta: "What's running?",
    });
    openai.emit({ type: "session.output_transcript.delta", event_id: "o1", delta: "Two threads." });
    await gateway.endCall(callId);
    expect(gateway.store.state.turns.map((t) => [t.role, t.text])).toEqual([
      ["user", "What's running?"],
      ["assistant", "Two threads."],
    ]);
  });

  it("ends the call when T3's sign-in expires mid-call", async () => {
    await startedCall();
    t3.status = 401;
    openai.emit({
      type: "response.event",
      event_id: "a1",
      delegation_id: "d1",
      event: {
        type: "response.output_item.done",
        item: { type: "function_call", call_id: "c1", name: "t3_thread_list", arguments: "{}" },
      },
    });
    await waitFor(() => events.some((e) => e.type === "notice" && /sign-in expired/.test(e.text)));
    await waitFor(() => received("session.close").length === 1);
  });

  it("closes unconfirmed when OpenAI never confirms", async () => {
    const { callId } = await startedCall();
    openai.autoClose = false;
    await gateway.endCall(callId);
    expect(gateway.store.state.usage[0]).toMatchObject({ confirmed: false, reason: "hung_up" });
  });

  it("keeps the open call when its replacement fails to start", async () => {
    const first = await startedCall();
    openai.createStatus = 429;
    await expect(gateway.startCall("offer-2", "device-1")).rejects.toMatchObject({
      code: "openai_quota",
    });
    expect(gateway.snapshot().call?.callId).toBe(first.callId);
    expect(received("session.close")).toHaveLength(0);
  });

  it("sets up simultaneous calls one at a time and leaves only the last open", async () => {
    const [a, b] = await Promise.all([
      gateway.startCall("offer-a", "d"),
      gateway.startCall("offer-b", "d"),
    ]);
    expect(openai.sessions.map((s) => (s.body.transport as { sdp: string }).sdp)).toEqual([
      "offer-a",
      "offer-b",
    ]);
    expect(gateway.snapshot().call?.callId).toBe(b.callId);
    await waitFor(() =>
      events.some((e) => e.type === "call" && e.callId === a.callId && e.state === "closed"),
    );
  });

  it("ends the call of a device that was revoked", async () => {
    const credentials = new CredentialStore(home);
    credentials.update((c) => ({
      ...c,
      devices: [
        { id: "device-1", name: "Phone", tokenSha256: "x", createdAt: "", lastSeenAt: null },
      ],
    }));
    await startedCall();
    gateway.endRevokedCall();
    expect(received("session.close")).toHaveLength(0);
    credentials.update((c) => ({ ...c, devices: [] }));
    gateway.endRevokedCall();
    await waitFor(() => received("session.close").length === 1);
  });

  it("replaces an open call with a new one", async () => {
    const first = await startedCall();
    const second = await gateway.startCall("offer-2", "device-1");
    expect(second.callId).not.toBe(first.callId);
    await waitFor(() => received("session.close").length === 1);
    expect(gateway.snapshot().call?.callId).toBe(second.callId);
  });

  it("closes a call whose backend configuration was rejected at startup", async () => {
    await startedCall();
    openai.emit({
      type: "error",
      event_id: "err",
      error: { code: "responses_validation_failed", message: "bad tool" },
    });
    await waitFor(() => received("session.close").length === 1);
    expect(events.some((e) => e.type === "notice" && e.text.includes("bad tool"))).toBe(true);
  });
});
