import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";

import type { McpCallResult, McpTool } from "../src/t3.ts";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = "";
    request.on("data", (chunk) => (data += chunk));
    request.on("end", () => resolve(data));
  });
}

function readBytes(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the fake speech endpoint returns: not real MP3, but bytes a test can recognise. */
export const FAKE_MP3 = Buffer.from("ID3 fake mp3 audio");

/** A Responses API output item calling a function. */
export function functionCall(
  name: string,
  args: Record<string, unknown> = {},
  callId = `call_${name}`,
): Record<string, unknown> {
  return { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) };
}

/** A Responses API output item with the model's reply. */
export function message(text: string): Record<string, unknown> {
  return {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

export async function waitFor<T>(
  check: () => T | undefined | false,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---------------------------------------------------------------------------
// OpenAI: POST /v1/live/sessions and the sideband WebSocket; for turns, POST /v1/responses,
// /v1/audio/transcriptions and /v1/audio/speech.

export interface FakeOpenAI {
  baseUrl: string;
  sessions: Array<{
    id: string;
    body: Record<string, unknown>;
    headers: IncomingMessage["headers"];
  }>;
  /** Every Responses request, in order, recorded when it arrives. */
  responses: Array<{ body: Record<string, any>; headers: IncomingMessage["headers"] }>;
  /** Answers a Responses request with its output items; the fake adds the id (`resp_<n>`). */
  respond: (
    body: Record<string, any>,
  ) =>
    | { output: Array<Record<string, unknown>> }
    | Promise<{ output: Array<Record<string, unknown>> }>;
  responsesStatus: number;
  transcriptions: Array<{
    model: string;
    responseFormat: string | null;
    fileName: string;
    fileType: string;
    bytes: number;
    headers: IncomingMessage["headers"];
  }>;
  /** What every recording says. */
  transcript: string;
  transcriptionStatus: number;
  speech: Array<{ body: Record<string, unknown>; headers: IncomingMessage["headers"] }>;
  speechStatus: number;
  /** A 200 from `/v1/responses` or `/v1/audio/transcriptions` that is not JSON, or breaks off. */
  malformed: "garbage" | "cut" | null;
  /** Every event the gateway sent on any sideband or primary socket, in order. */
  received: Array<Record<string, unknown>>;
  attachCount: () => number;
  /** The relay calls' primary sockets (`wss://…/v1/live/sessions`), as they started. */
  starts: Array<{ session: Record<string, any>; headers: IncomingMessage["headers"] }>;
  /** The upgrade's answer to a primary socket: 101, or a status that refuses it. */
  primaryStatus: number;
  /** When set, `session.start` is answered with this error and the socket closes. */
  startError?: Record<string, unknown>;
  /** OpenAI ends the session as it starts: `session.closed` right behind `session.started`. */
  endAfterStart: boolean;
  /** Sends to the socket that connected last, sideband or primary. */
  emit: (event: Record<string, unknown>) => void;
  dropSocket: () => void;
  /** Refuses every new sideband, so a dropped one is not replaced. */
  stopAttach: boolean;
  createStatus: number;
  /** Status of `GET /v1/models/:id` for a good key. */
  modelStatus: number;
  /** Answers the client's SDP offer for real (the loopback call test); else a placeholder. */
  answer?: (offerSdp: string) => Promise<string>;
  autoClose: boolean;
  /** Answers `session.update` with `session.updated`, as OpenAI does before it validates. */
  autoUpdate: boolean;
  close: () => Promise<void>;
}

export async function startFakeOpenAI(): Promise<FakeOpenAI> {
  let counter = 0;
  let socket: WebSocket | undefined;
  let attaches = 0;
  const fake: FakeOpenAI = {
    baseUrl: "",
    sessions: [],
    responses: [],
    respond: () => ({ output: [message("OK.")] }),
    responsesStatus: 200,
    transcriptions: [],
    transcript: "What's running?",
    transcriptionStatus: 200,
    speech: [],
    speechStatus: 200,
    malformed: null,
    received: [],
    attachCount: () => attaches,
    starts: [],
    primaryStatus: 101,
    endAfterStart: false,
    emit: (event) => socket?.send(JSON.stringify(event)),
    dropSocket: () => socket?.terminate(),
    createStatus: 201,
    modelStatus: 200,
    autoClose: true,
    autoUpdate: true,
    stopAttach: false,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  const fail = (response: ServerResponse, status: number) =>
    response
      .writeHead(status, { "content-type": "application/json" })
      .end(JSON.stringify({ error: { message: `failed with ${status}` } }));
  /** A 200 with `body`, or, when `malformed` says so, one that is not JSON or breaks off. */
  const ok = (response: ServerResponse, body: unknown) => {
    if (fake.malformed === "garbage") {
      response.writeHead(200, { "content-type": "application/json" }).end("<html>oops</html>");
      return;
    }
    if (fake.malformed === "cut") {
      response.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      response.write(JSON.stringify(body).slice(0, 10));
      setTimeout(() => response.socket?.destroy(), 10);
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    if (
      request.method === "POST" &&
      request.url?.startsWith("/v1/") &&
      request.url !== "/v1/live/sessions"
    ) {
      if (request.headers.authorization !== "Bearer sk-test") {
        await readBytes(request);
        fail(response, 401);
        return;
      }
    }
    if (request.method === "POST" && request.url === "/v1/responses") {
      const body = JSON.parse(await readBody(request)) as Record<string, any>;
      fake.responses.push({ body, headers: request.headers });
      const index = fake.responses.length;
      if (fake.responsesStatus !== 200) {
        fail(response, fake.responsesStatus);
        return;
      }
      const { output } = await fake.respond(body);
      ok(response, { id: `resp_${index}`, object: "response", status: "completed", output });
      return;
    }
    if (request.method === "POST" && request.url === "/v1/audio/transcriptions") {
      // Parsed the way fetch parses multipart, so the file arrives as OpenAI would see it.
      const form = await new Request("http://fake/", {
        method: "POST",
        headers: { "content-type": request.headers["content-type"] ?? "" },
        body: new Uint8Array(await readBytes(request)),
      }).formData();
      const file = form.get("file") as File;
      fake.transcriptions.push({
        model: String(form.get("model")),
        responseFormat: form.get("response_format") as string | null,
        fileName: file.name,
        fileType: file.type,
        bytes: file.size,
        headers: request.headers,
      });
      if (fake.transcriptionStatus !== 200) {
        fail(response, fake.transcriptionStatus);
        return;
      }
      ok(response, { text: fake.transcript, usage: { type: "duration", seconds: 2 } });
      return;
    }
    if (request.method === "POST" && request.url === "/v1/audio/speech") {
      fake.speech.push({
        body: JSON.parse(await readBody(request)) as Record<string, unknown>,
        headers: request.headers,
      });
      if (fake.speechStatus !== 200) {
        fail(response, fake.speechStatus);
        return;
      }
      response.writeHead(200, { "content-type": "audio/mpeg" }).end(FAKE_MP3);
      return;
    }
    const model = /^\/v1\/models\/([^/]+)$/.exec(request.url ?? "");
    if (request.method === "GET" && model) {
      const status = request.headers.authorization !== "Bearer sk-test" ? 401 : fake.modelStatus;
      response
        .writeHead(status, { "content-type": "application/json" })
        .end(
          JSON.stringify(
            status === 200
              ? { id: decodeURIComponent(model[1]!), object: "model" }
              : { error: { message: status === 401 ? "Incorrect API key" : "model not found" } },
          ),
        );
      return;
    }
    if (request.method === "POST" && request.url === "/v1/live/sessions") {
      const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
      if (request.headers.authorization !== "Bearer sk-test") {
        response
          .writeHead(401, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "bad key" } }));
        return;
      }
      if (fake.createStatus !== 201) {
        response
          .writeHead(fake.createStatus, { "content-type": "application/json" })
          .end(JSON.stringify({ error: { message: "nope" } }));
        return;
      }
      const id = `live_${++counter}`;
      fake.sessions.push({ id, body, headers: request.headers });
      const offer = (body.transport as { sdp?: string } | undefined)?.sdp ?? "";
      const sdp = fake.answer ? await fake.answer(offer) : `answer-for-${id}`;
      response
        .writeHead(201, { "content-type": "application/json" })
        .end(JSON.stringify({ session: { id }, transport: { type: "webrtc", sdp } }));
      return;
    }
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  let updates = 0;
  const answerCommand = (ws: WebSocket, event: Record<string, unknown>) => {
    if (event.type === "session.update" && fake.autoUpdate)
      ws.send(
        JSON.stringify({
          type: "session.updated",
          event_id: `evt_updated_${++updates}`,
          client_event_id: event.event_id,
        }),
      );
    if (event.type !== "session.close" || !fake.autoClose) return;
    ws.send(
      JSON.stringify({
        type: "session.closed",
        event_id: `evt_closed_${Date.now()}`,
        reason: "close_requested",
        usage: { seconds: 42 },
      }),
    );
    setTimeout(() => ws.close(1000), 5);
  };
  server.on("upgrade", (request, upgradeSocket, head) => {
    const authorized = request.headers.authorization === "Bearer sk-test";
    if (request.url === "/v1/live/sessions") {
      // The primary socket, as a relay call opens it: refused with a status the client can read.
      const status = authorized ? fake.primaryStatus : 401;
      if (status !== 101) {
        upgradeSocket.end(`HTTP/1.1 ${status} Refused\r\nContent-Length: 0\r\n\r\n`);
        return;
      }
      wss.handleUpgrade(request, upgradeSocket, head, (ws) => {
        socket = ws;
        ws.on("message", (data) => {
          const event = JSON.parse(data.toString()) as Record<string, any>;
          fake.received.push(event);
          if (event.type === "session.start") {
            fake.starts.push({ session: event.session, headers: request.headers });
            if (fake.startError) {
              ws.send(
                JSON.stringify({ type: "error", event_id: "evt_err", error: fake.startError }),
              );
              setTimeout(() => ws.close(1008), 5);
              return;
            }
            const id = `live_${++counter}`;
            // Corked, so that both events arrive in one read when the session ends at once.
            const tcp = (ws as unknown as { _socket: import("node:net").Socket })._socket;
            tcp.cork();
            // As OpenAI does: the resolved configuration comes back whole.
            ws.send(
              JSON.stringify({
                type: "session.started",
                event_id: `evt_started_${id}`,
                session: { ...event.session, id, status: "active" },
              }),
            );
            if (fake.endAfterStart) {
              ws.send(
                JSON.stringify({
                  type: "session.closed",
                  event_id: `evt_closed_${id}`,
                  reason: "server_error",
                  usage: { seconds: 0 },
                }),
              );
              setTimeout(() => ws.close(1000), 5);
            }
            tcp.uncork();
          }
          answerCommand(ws, event);
        });
      });
      return;
    }
    if (
      !/^\/v1\/live\/sessions\/[^/]+\/attach$/.test(request.url ?? "") ||
      !authorized ||
      fake.stopAttach
    ) {
      upgradeSocket.destroy();
      return;
    }
    wss.handleUpgrade(request, upgradeSocket, head, (ws) => {
      attaches += 1;
      socket = ws;
      ws.on("message", (data) => {
        const event = JSON.parse(data.toString()) as Record<string, unknown>;
        fake.received.push(event);
        answerCommand(ws, event);
      });
    });
  });
  const port = await listen(server);
  fake.baseUrl = `http://127.0.0.1:${port}/v1`;
  return fake;
}

// ---------------------------------------------------------------------------
// T3 Code: POST /mcp with tools/list, tools/call and events/stream.

export const TOKEN = "t3-token";

export function textResult(data: unknown, isError = false): McpCallResult {
  return isError
    ? { content: [{ type: "text", text: JSON.stringify(data) }], isError: true }
    : {
        content: [{ type: "text", text: JSON.stringify(data) }],
        structuredContent: data,
        isError: false,
      };
}

export interface FakeT3 {
  origin: string;
  tools: McpTool[];
  handlers: Record<
    string,
    (args: Record<string, unknown>) => McpCallResult | Promise<McpCallResult>
  >;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  streams: Map<string, Array<{ cursor: unknown; response: ServerResponse }>>;
  status: number;
  sseResponses: boolean;
  /** How long `tools/list` takes to answer. */
  listDelayMs: number;
  /** Sign-in: codes a pairing decision accepts, and what was issued and revoked. */
  signIn: {
    codes: Set<string>;
    approvals: Array<{ code: string; access: string }>;
    issued: string[];
    revoked: string[];
  };
  push: (name: string, data: Record<string, unknown>, cursor: string) => void;
  endStreams: () => void;
  close: () => Promise<void>;
}

export const SAMPLE_TOOLS: McpTool[] = [
  {
    name: "t3_thread_list",
    description: "List threads.",
    inputSchema: { type: "object", properties: { allProjects: { type: "boolean" } } },
  },
  {
    name: "t3_thread_launch",
    description: "Launch a thread.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" }, message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "t3_thread_read",
    description: "Read a thread.",
    inputSchema: { type: "object", properties: { threadId: { type: "string" } } },
  },
  {
    name: "t3_thread_interrupt",
    description: "Interrupt.",
    inputSchema: { type: "object", properties: { threadId: { type: "string" } } },
  },
  {
    name: "t3_project_list",
    description: "Projects.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "t3_project_delete",
    description: "Delete a project.",
    inputSchema: { type: "object", properties: { projectId: { type: "string" } } },
  },
  {
    name: "pull_request_list",
    description: "PRs.",
    inputSchema: {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {},
    },
  },
  {
    name: "delegate_task",
    description: "Thread only.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "preview_open",
    description: "Thread only.",
    inputSchema: { type: "object", properties: {} },
  },
];

export async function startFakeT3(): Promise<FakeT3> {
  const fake: FakeT3 = {
    origin: "",
    tools: SAMPLE_TOOLS,
    handlers: {
      t3_project_list: () =>
        textResult({ projects: [{ id: "p1", title: "Website" }], nextCursor: null }),
    },
    calls: [],
    streams: new Map(),
    status: 200,
    listDelayMs: 0,
    sseResponses: false,
    signIn: { codes: new Set(), approvals: [], issued: [], revoked: [] },
    push: (name, data, cursor) => {
      for (const stream of fake.streams.get(name) ?? []) {
        stream.response.write(
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/events/event", params: { eventId: `evt_${cursor}`, name, data, cursor } })}\n\n`,
        );
      }
    },
    endStreams: () => {
      for (const list of fake.streams.values()) for (const stream of list) stream.response.end();
      fake.streams.clear();
    },
    close: async () => {
      fake.endStreams();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  const sendJson = (response: ServerResponse, status: number, body: unknown) =>
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", fake.origin);
    if (request.method === "GET" && url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      sendJson(response, 200, {
        resource: `${fake.origin}/mcp`,
        authorization_servers: [fake.origin],
        resource_name: "T3 Code",
      });
      return;
    }
    if (request.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
      sendJson(response, 200, {
        issuer: fake.origin,
        authorization_endpoint: `${fake.origin}/oauth/mcp/authorize`,
        token_endpoint: `${fake.origin}/oauth/mcp/token`,
        registration_endpoint: `${fake.origin}/oauth/mcp/register`,
        revocation_endpoint: `${fake.origin}/oauth/mcp/revoke`,
      });
      return;
    }
    // For a `t3` stub in another process: mints a code this fake accepts, as `t3` would print it.
    if (request.method === "POST" && url.pathname === "/test/pairing-code") {
      const n = fake.signIn.codes.size + fake.signIn.approvals.length + 1;
      const credential = `T3STUB${String(n).padStart(6, "0")}`;
      fake.signIn.codes.add(credential);
      sendJson(response, 200, { id: `cred-${n}`, credential, scopes: [] });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/mcp/register") {
      await readBody(request);
      sendJson(response, 201, { client_id: `client-${fake.signIn.issued.length + 1}` });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/mcp/decision") {
      const body = JSON.parse(await readBody(request)) as {
        authorization: { redirect_uri: string; state: string };
        decision: { _tag: string; access: string; code: string };
      };
      if (!fake.signIn.codes.has(body.decision.code)) {
        sendJson(response, 400, { message: "The pairing code is invalid or has expired." });
        return;
      }
      fake.signIn.codes.delete(body.decision.code);
      fake.signIn.approvals.push({ code: body.decision.code, access: body.decision.access });
      const redirect = new URL(body.authorization.redirect_uri);
      redirect.searchParams.set("code", `authcode-${fake.signIn.approvals.length}`);
      redirect.searchParams.set("state", body.authorization.state);
      sendJson(response, 200, { redirectTo: redirect.toString() });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/mcp/token") {
      await readBody(request);
      const token = `t3-issued-${fake.signIn.issued.length + 1}`;
      fake.signIn.issued.push(token);
      sendJson(response, 200, { access_token: token, expires_in: 30 * 86_400 });
      return;
    }
    if (request.method === "POST" && url.pathname === "/oauth/mcp/revoke") {
      const token = new URLSearchParams(await readBody(request)).get("token");
      if (token) fake.signIn.revoked.push(token);
      response.writeHead(200).end();
      return;
    }
    if (request.url !== "/mcp" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    const bearer = (request.headers.authorization ?? "").slice(7);
    const issued = fake.signIn.issued.includes(bearer) && !fake.signIn.revoked.includes(bearer);
    if ((bearer !== TOKEN && !issued) || fake.status === 401) {
      response.writeHead(401).end();
      return;
    }
    const message = JSON.parse(await readBody(request)) as {
      id: number;
      method: string;
      params: Record<string, unknown>;
    };
    if (request.headers["mcp-method"] !== message.method) {
      response.writeHead(400).end("mcp-method mismatch");
      return;
    }
    const reply = async (result: unknown) => {
      const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
      if (fake.sseResponses) {
        response
          .writeHead(200, { "content-type": "text/event-stream" })
          .end(`: keepalive\n\ndata: ${body}\n\n`);
      } else {
        response.writeHead(200, { "content-type": "application/json" }).end(body);
      }
    };
    switch (message.method) {
      case "tools/list": {
        if (fake.listDelayMs) await sleep(fake.listDelayMs);
        const cursor = message.params.cursor as string | undefined;
        const half = Math.ceil(fake.tools.length / 2);
        await reply(
          cursor
            ? { tools: fake.tools.slice(half) }
            : { tools: fake.tools.slice(0, half), nextCursor: "page2" },
        );
        return;
      }
      case "tools/call": {
        const name = String(message.params.name);
        const args = (message.params.arguments ?? {}) as Record<string, unknown>;
        fake.calls.push({ name, args });
        const handler = fake.handlers[name];
        await reply(
          handler
            ? await handler(args)
            : textResult({ code: "unknown", message: `no handler for ${name}` }, true),
        );
        return;
      }
      case "events/stream": {
        const name = String(message.params.name);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(
          `data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/events/active", params: { cursor: message.params.cursor ?? "boot.0", truncated: false } })}\n\n`,
        );
        response.write(": keepalive\n\n");
        const list = fake.streams.get(name) ?? [];
        list.push({ cursor: message.params.cursor, response });
        fake.streams.set(name, list);
        request.on("close", () => {
          const current = fake.streams.get(name) ?? [];
          fake.streams.set(
            name,
            current.filter((entry) => entry.response !== response),
          );
        });
        return;
      }
      default:
        response.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          }),
        );
    }
  });
  const port = await listen(server);
  fake.origin = `http://127.0.0.1:${port}`;
  return fake;
}

// ---------------------------------------------------------------------------
// A sealer for tests: reversible, never touches a keychain. `broken` makes `open` fail, as when the
// keychain entry was deleted; `refuse` makes `seal` throw, as when the keychain is locked.

export function fakeSealer(options: { broken?: boolean; refuse?: boolean } = {}) {
  const state = { broken: options.broken ?? false, refuse: options.refuse ?? false };
  return {
    state,
    seal(plain: string): string {
      if (state.refuse) throw new Error("keychain locked");
      return `sealed:${Buffer.from(plain).toString("base64")}`;
    },
    open(sealed: string): string | null {
      if (state.broken || !sealed.startsWith("sealed:")) return null;
      return Buffer.from(sealed.slice(7), "base64").toString();
    },
  };
}

// ---------------------------------------------------------------------------
// A fake `Run`: answers `t3`, `tailscale` and `wsl.exe` from a script of handlers, and records
// every invocation.

export interface FakeRunCall {
  file: string;
  args: string[];
  input?: string;
  env?: NodeJS.ProcessEnv;
  verbatim?: boolean;
}

export type FakeRunHandler = (
  call: FakeRunCall,
) =>
  | { code?: number; stdout?: string; stderr?: string }
  | Promise<{ code?: number; stdout?: string; stderr?: string }>;

export function fakeRun(handler: FakeRunHandler) {
  const calls: FakeRunCall[] = [];
  const run = async (
    file: string,
    args: string[],
    options: { input?: string; env?: NodeJS.ProcessEnv; verbatim?: boolean; timeoutMs: number },
  ) => {
    const call: FakeRunCall = {
      file,
      args,
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.env ? { env: options.env } : {}),
      ...(options.verbatim ? { verbatim: true } : {}),
    };
    calls.push(call);
    const result = await handler(call);
    return { code: result.code ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  return { run, calls };
}

/** A fake `t3` behind a Run: `auth pairing create` mints a code the fake T3 accepts. */
export function fakeT3Cli(t3: FakeT3, options: { fail?: string } = {}) {
  let counter = 0;
  return fakeRun((call) => {
    const line = call.input ?? `${call.args.join(" ")}`;
    if (options.fail) return { code: 1, stderr: `starting\n${options.fail}\n` };
    if (/auth pairing create/.test(line)) {
      counter += 1;
      const credential = `T3CODE${String(counter).padStart(6, "0")}`;
      t3.signIn.codes.add(credential);
      return { stdout: JSON.stringify({ id: `cred-${counter}`, credential, scopes: [] }) };
    }
    if (/auth pairing revoke/.test(line)) return { stdout: "" };
    return { code: 127, stderr: "unknown command" };
  });
}

/** A T3 home whose server-runtime.json points at `origin` with a live pid (this process). */
export function fakeT3Home(
  dir: string,
  options: { origin?: string; pid?: number; serverVersion?: string } = {},
): string {
  const home = `${dir}/t3home`;
  mkdirSync(`${home}/userdata`, { recursive: true });
  if (options.origin)
    writeFileSync(
      `${home}/userdata/server-runtime.json`,
      JSON.stringify({
        pid: options.pid ?? process.pid,
        host: "127.0.0.1",
        port: Number(new URL(options.origin).port),
        origin: options.origin,
        serverVersion: options.serverVersion ?? "0.1.13",
      }),
    );
  return home;
}
