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
// OpenAI: POST /v1/live/sessions and the sideband WebSocket.

export interface FakeOpenAI {
  baseUrl: string;
  sessions: Array<{
    id: string;
    body: Record<string, unknown>;
    headers: IncomingMessage["headers"];
  }>;
  /** Every event the gateway sent on any sideband, in order. */
  received: Array<Record<string, unknown>>;
  attachCount: () => number;
  emit: (event: Record<string, unknown>) => void;
  dropSocket: () => void;
  createStatus: number;
  /** Status of `GET /v1/models/:id` for a good key. */
  modelStatus: number;
  autoClose: boolean;
  close: () => Promise<void>;
}

export async function startFakeOpenAI(): Promise<FakeOpenAI> {
  let counter = 0;
  let socket: WebSocket | undefined;
  let attaches = 0;
  const fake: FakeOpenAI = {
    baseUrl: "",
    sessions: [],
    received: [],
    attachCount: () => attaches,
    emit: (event) => socket?.send(JSON.stringify(event)),
    dropSocket: () => socket?.terminate(),
    createStatus: 201,
    modelStatus: 200,
    autoClose: true,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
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
      response.writeHead(201, { "content-type": "application/json" }).end(
        JSON.stringify({
          session: { id },
          transport: { type: "webrtc", sdp: `answer-for-${id}` },
        }),
      );
      return;
    }
    response.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, upgradeSocket, head) => {
    if (
      !/^\/v1\/live\/sessions\/[^/]+\/attach$/.test(request.url ?? "") ||
      request.headers.authorization !== "Bearer sk-test"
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
        if (event.type === "session.close" && fake.autoClose) {
          ws.send(
            JSON.stringify({
              type: "session.closed",
              event_id: `evt_closed_${Date.now()}`,
              reason: "close_requested",
              usage: { seconds: 42 },
            }),
          );
          setTimeout(() => ws.close(1000), 5);
        }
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
    sseResponses: false,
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
  const server = createServer(async (request, response) => {
    if (request.url !== "/mcp" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== `Bearer ${TOKEN}` || fake.status === 401) {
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
