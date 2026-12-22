import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPairingCode } from "../src/devices.ts";
import { Gateway } from "../src/gateway.ts";
import { createApp } from "../src/server.ts";
import { loadConfig, ConfigSchema, CredentialStore } from "../src/state.ts";
import {
  type FakeOpenAI,
  type FakeT3,
  startFakeOpenAI,
  startFakeT3,
  TOKEN,
  waitFor,
} from "./fakes.ts";

let openai: FakeOpenAI;
let t3: FakeT3;
let gateway: Gateway;
let home: string;
let app: ReturnType<typeof createApp>;
let token: string;

const auth = () => ({ authorization: `Bearer ${token}` });

beforeEach(async () => {
  openai = await startFakeOpenAI();
  t3 = await startFakeT3();
  home = mkdtempSync(join(tmpdir(), "hark-srv-"));
  const credentials = new CredentialStore(home);
  credentials.update((c) => ({
    ...c,
    openaiApiKey: "sk-test",
    t3: {
      origin: t3.origin,
      accessToken: TOKEN,
      expiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
      clientId: "c",
      access: "auto",
    },
  }));
  gateway = new Gateway({
    config: ConfigSchema.parse({ live: { baseUrl: openai.baseUrl }, t3Origin: t3.origin }),
    home,
    env: {},
    callTiming: { goodbyeMs: 10, closeTimeoutMs: 300 },
  });
  const web = join(home, "web");
  mkdirSync(join(web, "assets"), { recursive: true });
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Hark</title>");
  writeFileSync(join(web, "assets", "app.js"), "console.log(1)");
  app = createApp(gateway, { webRoot: web, heartbeatMs: 20, streamMaxMs: 300 });
  const { code } = createPairingCode(credentials);
  const response = await app.request("/v1/pair", {
    method: "POST",
    body: JSON.stringify({ code, device: "Test" }),
    headers: { "content-type": "application/json" },
  });
  token = ((await response.json()) as { token: string }).token;
});

afterEach(async () => {
  await gateway.stop();
  await openai.close();
  await t3.close();
});

describe("routes", () => {
  it("edits only the shared prompt on paired devices and rejects stale writes", async () => {
    const path = "/v1/base-prompt";
    const put = (body: unknown, headers = auth()) =>
      app.request(path, { method: "PUT", headers, body: JSON.stringify(body) });
    expect((await app.request(path)).status).toBe(401);
    expect((await app.request(path, { method: "PUT" })).status).toBe(401);
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ instructions: { live: "Private." }, history: false }),
    );
    const initial = (await (await app.request(path, { headers: auth() })).json()) as {
      revision: string;
    };
    expect(initial).toEqual({ base: "", revision: expect.any(String) });
    expect((await put({ ...initial, base: "x".repeat(4001) })).status).toBe(400);
    expect((await put({ ...initial, base: null })).status).toBe(400);
    const saved = await put({
      ...initial,
      base: "  En français.  ",
      history: true,
      instructions: { live: "oops" },
    });
    expect(saved.status).toBe(200);
    expect(loadConfig(home)).toMatchObject({
      history: false,
      instructions: { base: "En français.", live: "Private." },
    });
    expect(gateway.basePrompt().base).toBe("En français.");
    expect((await put(initial)).status).toBe(409);
    expect((await put({ ...gateway.basePrompt(), base: "" })).status).toBe(200);
    expect(loadConfig(home).instructions.base).toBeNull();
  });

  it("pairs once and rate limits guesses", async () => {
    expect(token).toMatch(/^[\w-]{43}$/);
    const responses = [];
    for (let i = 0; i < 21; i += 1)
      responses.push(
        (
          await app.request("/v1/pair", {
            method: "POST",
            body: JSON.stringify({ code: "WRONGONE" }),
          })
        ).status,
      );
    expect(responses.slice(-2)).toEqual([401, 429]);
    expect(responses.filter((status) => status === 401)).toHaveLength(20);
  });

  it("requires a device token", async () => {
    expect((await app.request("/v1/state")).status).toBe(401);
    expect(
      (await app.request("/v1/state", { headers: { authorization: "Bearer nope" } })).status,
    ).toBe(401);
    const state = (await (await app.request("/v1/state", { headers: auth() })).json()) as Record<
      string,
      any
    >;
    expect(state.environment).toMatchObject({ origin: t3.origin, signedIn: true, access: "auto" });
    expect(state.call).toBeNull();
  });

  it("refuses cross-origin browser requests", async () => {
    const response = await app.request("http://localhost:3774/v1/state", {
      headers: { ...auth(), origin: "https://evil.example", host: "localhost:3774" },
    });
    expect(response.status).toBe(403);
    const same = await app.request("http://localhost:3774/v1/state", {
      headers: { ...auth(), origin: "http://localhost:3774", host: "localhost:3774" },
    });
    expect(same.status).toBe(200);
  });

  it("starts, messages and ends a call", async () => {
    const created = await app.request("/v1/calls", {
      method: "POST",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ sdp: "offer" }),
    });
    expect(created.status).toBe(201);
    const { callId, sdp } = (await created.json()) as { callId: string; sdp: string };
    expect(sdp).toBe("answer-for-live_1");
    await waitFor(() => openai.attachCount() === 1);
    expect(
      (
        await app.request(`/v1/calls/${callId}/text`, {
          method: "POST",
          headers: auth(),
          body: JSON.stringify({ text: "hi" }),
        })
      ).status,
    ).toBe(202);
    expect(
      (
        await app.request(`/v1/calls/nope/text`, {
          method: "POST",
          headers: auth(),
          body: JSON.stringify({ text: "hi" }),
        })
      ).status,
    ).toBe(404);
    const focus = async (id: string, body: unknown, headers: Record<string, string> = auth()) => {
      const init = { method: "PUT", headers, body: JSON.stringify(body) };
      return (await app.request(`/v1/calls/${id}/focus`, init)).status;
    };
    expect(await focus(callId, { threadId: null })).toBe(204);
    expect(await focus(callId, {})).toBe(400);
    expect(await focus(callId, { threadId: "" })).toBe(400);
    expect(await focus("nope", { threadId: "t1" })).toBe(404);
    expect(await focus(callId, { threadId: null }, {})).toBe(401);
    expect(
      (await app.request(`/v1/calls/${callId}`, { method: "DELETE", headers: auth() })).status,
    ).toBe(202);
    await waitFor(() => gateway.snapshot().call === null);
  });

  it("reports gateway errors with their code", async () => {
    openai.createStatus = 429;
    const response = await app.request("/v1/calls", {
      method: "POST",
      headers: auth(),
      body: JSON.stringify({ sdp: "offer" }),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: { code: "openai_quota" } });
    expect(
      (await app.request("/v1/calls", { method: "POST", headers: auth(), body: "{}" })).status,
    ).toBe(400);
  });

  it("streams a snapshot first, then events", async () => {
    const response = await app.request("/v1/events", { headers: auth() });
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    setTimeout(() => gateway.hub.emit({ type: "notice", level: "info", text: "hello" }), 50);
    const text = await response.text(); // the stream ends after streamMaxMs
    const types = [...text.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]);
    expect(types.slice(0, 3)).toEqual(["threads", "inbox", "call"]);
    expect(types).toContain("notice");
    expect(text).toContain(": keepalive");
  });

  it("serves the web app with a strict policy and SPA fallback", async () => {
    const page = await app.request("/some/route");
    expect(await page.text()).toContain("<title>Hark</title>");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const asset = await app.request("/assets/app.js");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    expect((await app.request("/v1/unknown", { headers: auth() })).status).toBe(404);
  });

  it("warns about a sign-in that expires soon and could not be renewed", async () => {
    const notices: string[] = [];
    gateway.hub.subscribe((event) => event.type === "notice" && notices.push(event.text));
    gateway.start();
    // No T3 Code with a `t3` command here, so renewal fails and the warning is today's.
    await waitFor(() => notices.length > 0);
    expect(notices[0]).toMatch(/expires in 3 days/);
  });
});
