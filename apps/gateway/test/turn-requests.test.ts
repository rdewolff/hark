import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TURN_AUDIO_MAX_BYTES } from "@hark/core/wire";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { EMPTY_REPLY, FALLBACK_REPLY, MAX_STEPS } from "../src/brain.ts";
import { createPairingCode } from "../src/devices.ts";
import { Gateway, type GatewayOptions } from "../src/gateway.ts";
import type { HubEvent } from "../src/hub.ts";
import { createApp } from "../src/server.ts";
import { ConfigSchema, CredentialStore } from "../src/state.ts";
import {
  FAKE_MP3,
  type FakeOpenAI,
  type FakeT3,
  functionCall,
  message,
  sleep,
  startFakeOpenAI,
  startFakeT3,
  textResult,
  TOKEN,
  waitFor,
} from "./fakes.ts";

let openai: FakeOpenAI;
let t3: FakeT3;
let gateway: Gateway;
let home: string;
let app: ReturnType<typeof createApp>;
let token: string;
let events: HubEvent[];

/** A recording as the watch makes one: an MPEG-4 file. */
const M4A = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypM4A "),
  Buffer.alloc(200),
]);

function makeGateway(options: Partial<GatewayOptions> = {}, config: Record<string, unknown> = {}) {
  const g = new Gateway({
    config: ConfigSchema.parse({
      live: { baseUrl: openai.baseUrl },
      t3Origin: t3.origin,
      ...config,
    }),
    home,
    env: {},
    ...options,
  });
  g.hub.subscribe((event) => events.push(event));
  return g;
}

async function pair(): Promise<string> {
  const { code } = createPairingCode(new CredentialStore(home));
  const response = await app.request("/v1/pair", {
    method: "POST",
    body: JSON.stringify({ code, device: "Watch" }),
  });
  return ((await response.json()) as { token: string }).token;
}

async function useGateway(g: Gateway) {
  await gateway?.stop();
  gateway = g;
  app = createApp(gateway);
  token = await pair();
}

beforeEach(async () => {
  openai = await startFakeOpenAI();
  t3 = await startFakeT3();
  home = mkdtempSync(join(tmpdir(), "hark-turn-"));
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
  await useGateway(makeGateway());
});

afterEach(async () => {
  await gateway.stop();
  await openai.close();
  await t3.close();
});

function post(
  body: NonNullable<RequestInit["body"]>,
  headers: Record<string, string>,
  path = "/v1/turns",
  as = token,
) {
  return app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${as}`, ...headers },
    body,
  });
}

const say = (text: string, extra: Record<string, unknown> = {}, as = token) =>
  post(JSON.stringify({ text, ...extra }), { "content-type": "application/json" }, "/v1/turns", as);

const callsTo = (name: string) => t3.calls.filter((call) => call.name === name);

/** Function names offered to the model in a Responses request. */
const offered = (body: Record<string, any>): string[] =>
  body.tools.map((tool: { name?: string; type: string }) => tool.name ?? tool.type);

/** The outputs a Responses request sends back, by call id. */
const outputsOf = (body: Record<string, any>): Record<string, string> =>
  Object.fromEntries(
    (body.input as Array<{ type?: string; call_id?: string; output?: string }>)
      .filter((item) => item.type === "function_call_output")
      .map((item) => [item.call_id, item.output]),
  );

/** Answers each Responses request with the next of these outputs. */
function script(...steps: Array<Array<Record<string, unknown>>>) {
  openai.respond = () => ({ output: steps.shift() ?? [message("Out of script.")] });
}

describe("a typed turn", () => {
  it("runs T3's tools until the model answers, then records the exchange", async () => {
    const threads = {
      threads: [{ threadId: "t1", title: "Fix the login bug", status: "running" }],
    };
    t3.handlers.t3_thread_list = () => textResult(threads);
    script(
      [functionCall("t3_thread_list")],
      [message("One thread is running: Fix the login bug.")],
    );

    const response = await say("  What's running?  ");
    expect(response.status).toBe(200);
    const result = (await response.json()) as Record<string, any>;
    expect(result).toMatchObject({
      transcript: "What's running?",
      reply: "One thread is running: Fix the login bug.",
      audio: null,
      threads: [],
      inbox: [],
    });
    expect(result.turnId).toMatch(/^turn_[0-9a-f]{12}$/);
    expect(callsTo("t3_thread_list")).toHaveLength(1);

    const [first, second] = openai.responses;
    expect(first!.body).toMatchObject({
      model: "gpt-6-luna",
      reasoning: { effort: "low" },
      tool_choice: "auto",
      parallel_tool_calls: true,
    });
    expect(first!.body.instructions).toContain("There is no live call");
    expect(first!.body.input[0].role).toBe("developer");
    expect(first!.body.input[0].content).toContain("context, not a request");
    expect(first!.body.input[0].content).toContain("Website");
    expect(first!.body.input.at(-1)).toEqual({ role: "user", content: "What's running?" });
    expect(first!.headers["openai-safety-identifier"]).toMatch(/^[0-9a-f]{64}$/);
    expect(first!.body.safety_identifier).toBe(first!.headers["openai-safety-identifier"]);
    expect(second!.body.previous_response_id).toBe("resp_1");
    expect(outputsOf(second!.body)).toEqual({ call_t3_thread_list: JSON.stringify(threads) });

    expect(events.filter((e) => e.type === "tool")).toEqual([
      { type: "tool", name: "t3_thread_list", state: "running" },
      { type: "tool", name: "t3_thread_list", state: "done" },
    ]);
    expect(gateway.store.state.turns.map((t) => [t.role, t.text])).toEqual([
      ["user", "What's running?"],
      ["assistant", "One thread is running: Fix the login bug."],
    ]);
    expect(openai.transcriptions).toHaveLength(0);
    expect(openai.speech).toHaveLength(0);
  });

  it("speaks the reply when asked to", async () => {
    const response = await say("Hello", { speak: true });
    const result = (await response.json()) as Record<string, any>;
    expect(result.audio).toEqual({ mime: "audio/mpeg", base64: FAKE_MP3.toString("base64") });
    expect(openai.speech[0]!.body).toEqual({
      model: "gpt-4o-mini-tts",
      input: "OK.",
      voice: "marin",
      response_format: "mp3",
    });
  });

  it("offers T3's tools without the hidden ones and without end_call", async () => {
    script([functionCall("end_call"), functionCall("delegate_task")], [message("Okay.")]);
    await say("That's all, bye.");
    const [first, second] = openai.responses;
    const names = offered(first!.body);
    expect(names).toContain("t3_thread_launch");
    expect(names).toContain("tool_search");
    expect(names).not.toContain("end_call");
    expect(names).not.toContain("delegate_task");
    expect(names).not.toContain("preview_open");
    // Called anyway, neither runs.
    expect(JSON.parse(outputsOf(second!.body).call_end_call!)).toEqual({
      error: "There is no call to end.",
    });
    expect(outputsOf(second!.body).call_delegate_task).toContain("not available");
    expect(callsTo("delegate_task")).toHaveLength(0);
  });
});

describe("a recorded turn", () => {
  it("transcribes the recording, runs the request and speaks the answer", async () => {
    openai.transcript = "  Start a thread in Website to add a hello file. ";
    t3.handlers.t3_thread_launch = () =>
      textResult({
        threadId: "t9",
        link: "https://app.t3.codes/t9",
        projectId: "p1",
        status: "starting",
      });
    t3.handlers.t3_thread_read = () =>
      textResult({
        thread: {
          threadId: "t9",
          title: "Add a hello file",
          projectId: "p1",
          link: "https://app.t3.codes/t9",
          status: "running",
        },
        items: [],
      });
    script(
      [
        functionCall("t3_thread_launch", {
          projectId: "p1",
          message: "Add hello.txt at the root.",
        }),
      ],
      [message("I started Add a hello file in Website.")],
    );

    const response = await post(M4A, { "content-type": "audio/mp4" });
    expect(response.status).toBe(200);
    const result = (await response.json()) as Record<string, any>;
    expect(result.transcript).toBe("Start a thread in Website to add a hello file.");
    expect(result.reply).toBe("I started Add a hello file in Website.");
    expect(result.audio).toEqual({ mime: "audio/mpeg", base64: FAKE_MP3.toString("base64") });
    // The new thread's card is described before the answer goes back.
    expect(result.threads).toEqual([
      expect.objectContaining({ threadId: "t9", title: "Add a hello file", project: "Website" }),
    ]);

    expect(openai.transcriptions).toEqual([
      expect.objectContaining({
        model: "gpt-transcribe",
        responseFormat: "json",
        fileName: "audio.m4a",
        fileType: "audio/mp4",
        bytes: M4A.length,
      }),
    ]);
    expect(openai.transcriptions[0]!.headers["openai-safety-identifier"]).toMatch(/^[0-9a-f]{64}$/);
    expect(openai.speech[0]!.body).toMatchObject({
      input: "I started Add a hello file in Website.",
      voice: "marin",
    });
    expect(gateway.threads.get("t9")?.status).toBe("running");
  });

  it("leaves the spoken reply out with speak=0", async () => {
    const response = await post(M4A, { "content-type": "audio/x-m4a" }, "/v1/turns?speak=0");
    expect(((await response.json()) as Record<string, unknown>).audio).toBeNull();
    expect(openai.speech).toHaveLength(0);
  });

  it("uses the configured models and a voice the speech endpoint has", async () => {
    await useGateway(
      makeGateway(
        {},
        {
          live: { baseUrl: openai.baseUrl, voice: "brise" },
          turns: { transcriptionModel: "stt-x", speechModel: "tts-x" },
        },
      ),
    );
    await post(M4A, { "content-type": "audio/mp4" });
    expect(openai.transcriptions[0]!.model).toBe("stt-x");
    expect(openai.speech[0]!.body).toMatchObject({ model: "tts-x", voice: "marin" });
  });

  it("answers in text when speech fails", async () => {
    openai.speechStatus = 500;
    const response = await post(M4A, { "content-type": "audio/mp4" });
    expect(response.status).toBe(200);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      reply: "OK.",
      audio: null,
    });
  });

  it("says 422 no_speech when the recording held nothing intelligible", async () => {
    for (const transcript of ["", " ... ", "?"]) {
      openai.transcript = transcript;
      const response = await post(M4A, { "content-type": "audio/mp4" });
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ error: { code: "no_speech" } });
    }
    expect(openai.responses).toHaveLength(0);
    expect(gateway.store.state.turns).toHaveLength(0);
  });
});

describe("what a turn refuses", () => {
  it("refuses a recording over 2 MB, and keeps 64 KB for every other route", async () => {
    const big = await post(Buffer.alloc(TURN_AUDIO_MAX_BYTES + 1), { "content-type": "audio/mp4" });
    expect(big.status).toBe(413);
    expect(await big.json()).toMatchObject({ error: { code: "bad_request" } });
    expect(openai.transcriptions).toHaveLength(0);

    const fits = await post(Buffer.concat([M4A, Buffer.alloc(200_000)]), {
      "content-type": "audio/mp4",
    });
    expect(fits.status).toBe(200);

    const call = await app.request("/v1/calls", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ sdp: "x".repeat(70_000) }),
    });
    expect(call.status).toBe(413);
  });

  it("refuses what is neither text nor a supported recording", async () => {
    const cases: Array<[NonNullable<RequestInit["body"]>, Record<string, string>]> = [
      ["What's running?", { "content-type": "text/plain" }],
      [M4A, { "content-type": "audio/ogg" }],
      [M4A, {}],
      ["{}", { "content-type": "application/json" }],
      [JSON.stringify({ text: "   " }), { "content-type": "application/json" }],
      [JSON.stringify({ text: "x".repeat(4_001) }), { "content-type": "application/json" }],
      [Buffer.alloc(0), { "content-type": "audio/mp4" }],
    ];
    for (const [body, headers] of cases) {
      const response = await post(body, headers);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: "bad_request" } });
    }
    expect((await say("x".repeat(4_000))).status).toBe(200);
    expect(openai.responses).toHaveLength(1);
  });

  it("needs a paired device", async () => {
    expect((await say("What's running?", {}, "not-a-token")).status).toBe(401);
  });

  it("needs an OpenAI key", async () => {
    new CredentialStore(home).update((c) => ({ ...c, openaiApiKey: null }));
    const response = await say("What's running?");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "openai_auth" } });
    expect(openai.responses).toHaveLength(0);
  });

  it("gives OpenAI's failures the codes clients know", async () => {
    openai.transcriptionStatus = 401;
    let response = await post(M4A, { "content-type": "audio/mp4" });
    expect([response.status, ((await response.json()) as any).error.code]).toEqual([
      503,
      "openai_auth",
    ]);
    openai.transcriptionStatus = 400;
    response = await post(M4A, { "content-type": "audio/mp4" });
    expect([response.status, ((await response.json()) as any).error.code]).toEqual([
      400,
      "bad_request",
    ]);
    openai.responsesStatus = 429;
    response = await say("What's running?");
    expect([response.status, ((await response.json()) as any).error.code]).toEqual([
      502,
      "openai_quota",
    ]);
    openai.responsesStatus = 500;
    response = await say("What's running?");
    expect([response.status, ((await response.json()) as any).error.code]).toEqual([
      502,
      "turn_failed",
    ]);
  });

  it("fails with t3_auth_expired when T3 refuses the sign-in during the turn", async () => {
    openai.respond = () => {
      t3.status = 401;
      return { output: [functionCall("t3_thread_list")] };
    };
    const response = await say("What's running?");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "t3_auth_expired" } });
    // The model is not asked again, and the host is told.
    expect(openai.responses).toHaveLength(1);
    expect(events.some((e) => e.type === "notice" && e.code === "t3_auth_expired")).toBe(true);
    expect(gateway.store.state.turns).toHaveLength(0);
  });

  it("fails with T3's error when T3 Code cannot list its tools", async () => {
    t3.status = 401;
    let response = await say("What's running?");
    expect(await response.json()).toMatchObject({ error: { code: "t3_auth_expired" } });
    await t3.close();
    response = await say("What's running?");
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "t3_unreachable" } });
    t3 = await startFakeT3();
  });
});

describe("turns over time", () => {
  it("answers turns one at a time", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    openai.respond = async (body) => {
      const request = body.input.at(-1).content as string;
      if (request === "first") await held;
      return { output: [message(`Reply to ${request}.`)] };
    };
    const first = say("first");
    await waitFor(() => openai.responses.length === 1);
    const second = say("second");
    await sleep(150);
    // The second has not reached the model while the first is unanswered.
    expect(openai.responses).toHaveLength(1);
    release();
    const replies = await Promise.all(
      [first, second].map(async (r) => ((await (await r).json()) as any).reply),
    );
    expect(replies).toEqual(["Reply to first.", "Reply to second."]);
    expect(openai.responses.map((r) => r.body.input.at(-1).content)).toEqual(["first", "second"]);
  });

  it("runs a confirm-listed tool only after a yes in a later turn from the same device", async () => {
    t3.handlers.t3_project_delete = () => textResult({ deleted: true });
    const ask = message("Delete the Website project? It can't be undone.");
    const deleteWebsite = functionCall("t3_project_delete", { projectId: "p1" });

    // The model calls, retries on its own, then asks: nothing runs inside this turn.
    script([deleteWebsite], [deleteWebsite], [ask]);
    await say("Delete the Website project.");
    expect(callsTo("t3_project_delete")).toHaveLength(0);
    const refused = openai.responses
      .slice(1)
      .map((r) => JSON.parse(outputsOf(r.body).call_t3_project_delete!));
    expect(refused.every((output) => "confirmation_required" in output)).toBe(true);

    // Another device saying yes does not count.
    const other = await pair();
    script([deleteWebsite], [ask]);
    await say("Yes, delete it.", {}, other);
    expect(callsTo("t3_project_delete")).toHaveLength(0);

    // The same device's next turn is the answer.
    script([deleteWebsite], [message("Deleted the Website project.")]);
    const response = await say("Yes, delete it.");
    expect(((await response.json()) as any).reply).toBe("Deleted the Website project.");
    expect(callsTo("t3_project_delete")).toEqual([
      { name: "t3_project_delete", args: { projectId: "p1" } },
    ]);
  });

  it("does not take a yes after a turn whose reply never asked", async () => {
    await useGateway(makeGateway({ turnTiming: { answerMs: 300 } }));
    t3.handlers.t3_project_delete = () => textResult({ deleted: true });
    const deleteWebsite = functionCall("t3_project_delete", { projectId: "p1" });
    // Refused, then the model is too slow: the fallback goes back, which asked nothing.
    openai.respond = async (body) => {
      if (body.previous_response_id) await sleep(600);
      return { output: [deleteWebsite] };
    };
    expect(((await (await say("Delete the Website project.")).json()) as any).reply).toBe(
      FALLBACK_REPLY,
    );
    script([deleteWebsite], [message("Should I delete it?")]);
    await say("Yes, delete it.");
    expect(callsTo("t3_project_delete")).toHaveLength(0);
  });

  it("keeps the conversation for the next turn, capped, and none with history off", async () => {
    gateway.store.state.turns = Array.from({ length: 39 }, (_, i) => ({
      role: i % 2 ? ("assistant" as const) : ("user" as const),
      text: `turn ${i}`,
      at: new Date(Date.now() - 60_000).toISOString(),
    }));
    await say("What's running?");
    const input = openai.responses[0]!.body.input as Array<{ role: string; content: string }>;
    // The summary, the last 20 turns, then the request.
    expect(input).toHaveLength(22);
    expect(input[1]).toEqual({ role: "assistant", content: "turn 19" });
    expect(input.at(-2)).toEqual({ role: "user", content: "turn 38" });
    const turns = gateway.store.state.turns;
    expect(turns).toHaveLength(40);
    expect(turns[0]!.text).toBe("turn 1");
    expect(turns.slice(-2).map((t) => t.text)).toEqual(["What's running?", "OK."]);

    gateway.setConfig({ ...gateway.config, history: false });
    await say("And now?");
    expect(openai.responses[1]!.body.input).toEqual([
      expect.objectContaining({ role: "developer" }),
      { role: "user", content: "And now?" },
    ]);
    expect(gateway.store.state.turns.at(-1)!.text).toBe("OK.");
  });

  it("says a short fallback when the model runs out of steps or time", async () => {
    let n = 0;
    openai.respond = () => ({ output: [functionCall("t3_project_list", {}, `c${++n}`)] });
    let result = (await (await say("Keep going.")).json()) as any;
    expect(result.reply).toBe(FALLBACK_REPLY);
    expect(openai.responses).toHaveLength(MAX_STEPS);

    await useGateway(makeGateway({ turnTiming: { answerMs: 200 } }));
    openai.respond = async () => {
      await sleep(1_000);
      return { output: [message("Too late.")] };
    };
    const started = Date.now();
    result = (await (await say("Slow one.")).json()) as any;
    expect(result.reply).toBe(FALLBACK_REPLY);
    expect(Date.now() - started).toBeLessThan(900);

    openai.respond = () => ({ output: [] });
    result = (await (await say("Nothing to say?")).json()) as any;
    expect(result.reply).toBe(EMPTY_REPLY);
  });
});

describe("the inbox", () => {
  it("is background to a turn, and DELETE /v1/inbox empties it", async () => {
    gateway.store.state.inbox.push({
      at: new Date().toISOString(),
      text: 'Thread "Fix the login bug" in Website completed.',
    });
    const result = (await (await say("What's running?")).json()) as any;
    expect(openai.responses[0]!.body.input[0].content).toContain(
      'Reported while the user was away:\n- Thread "Fix the login bug" in Website completed.',
    );
    // A turn answers its request; the inbox stays until the watch clears it.
    expect(result.inbox).toHaveLength(1);

    const response = await app.request("/v1/inbox", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(204);
    expect(gateway.store.state.inbox).toEqual([]);
    expect(events.at(-1)).toEqual({ type: "inbox", inbox: [] });
  });
});
