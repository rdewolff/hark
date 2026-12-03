import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type MilestoneEnvelope, parseSse, T3AuthError, T3Client, T3RpcError } from "../src/t3.ts";
import { type FakeT3, startFakeT3, textResult, TOKEN, waitFor } from "./fakes.ts";

let t3: FakeT3;
beforeEach(async () => {
  t3 = await startFakeT3();
});
afterEach(async () => {
  await t3.close();
});

describe("parseSse", () => {
  it("returns data payloads and skips comments", () => {
    expect(parseSse(': keepalive\n\ndata: {"a":1}\n\ndata: x\ndata: y\n\n')).toEqual([
      '{"a":1}',
      "x\ny",
    ]);
  });
});

describe("T3Client", () => {
  it("lists every page of tools", async () => {
    const tools = await new T3Client(t3.origin, TOKEN).listTools();
    expect(tools.map((tool) => tool.name)).toEqual(t3.tools.map((tool) => tool.name));
  });

  it("reads JSON and SSE answers", async () => {
    const client = new T3Client(t3.origin, TOKEN);
    expect(await client.read("t3_project_list", {})).toEqual({
      projects: [{ id: "p1", title: "Website" }],
      nextCursor: null,
    });
    t3.sseResponses = true;
    expect(await client.read("t3_project_list", {})).toEqual({
      projects: [{ id: "p1", title: "Website" }],
      nextCursor: null,
    });
  });

  it("turns tool errors, auth failures and RPC errors into errors", async () => {
    t3.handlers.t3_thread_read = () => textResult({ message: "no thread" }, true);
    const client = new T3Client(t3.origin, TOKEN);
    await expect(client.read("t3_thread_read", {})).rejects.toThrow(T3RpcError);
    await expect(client.rpc("nope/method")).rejects.toThrow("Method not found");
    await expect(new T3Client(t3.origin, "wrong").listTools()).rejects.toThrow(T3AuthError);
  });

  it("reports an unreachable server", async () => {
    await expect(new T3Client("http://127.0.0.1:9", TOKEN).listTools()).rejects.toThrow(
      /not reachable/,
    );
  });

  it("follows an event stream until it ends", async () => {
    const client = new T3Client(t3.origin, TOKEN);
    const events: MilestoneEnvelope[] = [];
    let active = false;
    const done = client.streamEvents("thread.run_settled", {
      cursor: "boot.3",
      signal: new AbortController().signal,
      onActive: () => (active = true),
      onEvent: (event) => {
        events.push(event);
      },
    });
    await waitFor(() => t3.streams.get("thread.run_settled")?.length);
    expect(t3.streams.get("thread.run_settled")![0]!.cursor).toBe("boot.3");
    t3.push(
      "thread.run_settled",
      { id: "m1", type: "thread.run_settled", threadId: "t1" },
      "boot.4",
    );
    await waitFor(() => events.length);
    t3.endStreams();
    await done;
    expect(active).toBe(true);
    expect(events[0]).toMatchObject({
      name: "thread.run_settled",
      cursor: "boot.4",
      data: { threadId: "t1" },
    });
  });
});

describe("stream endings", () => {
  async function streamOnce(body: string) {
    const fetchImpl = (async () =>
      new Response(body, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })) as typeof fetch;
    const events: string[] = [];
    await new T3Client("http://t3", TOKEN, fetchImpl).streamEvents("thread.run_settled", {
      cursor: null,
      signal: new AbortController().signal,
      onEvent: (event) => {
        events.push(event.cursor);
      },
    });
    return events;
  }
  const frame = (method: string, params: unknown) =>
    `data: ${JSON.stringify({ jsonrpc: "2.0", method, params })}`;

  it("reads CRLF frames", async () => {
    const body = `${frame("notifications/events/event", { eventId: "e", name: "thread.run_settled", data: {}, cursor: "b.1" })}\r\n\r\n`;
    expect(await streamOnce(body)).toEqual(["b.1"]);
  });

  it("treats only a revocation as an auth failure", async () => {
    await expect(
      streamOnce(
        `${frame("notifications/events/terminated", { error: { code: -32024, message: "Access revoked" } })}\n\n`,
      ),
    ).rejects.toThrow(T3AuthError);
    const other = streamOnce(
      `${frame("notifications/events/terminated", { error: { code: -32000, message: "Server restarting" } })}\n\n`,
    );
    await expect(other).rejects.toThrow(T3RpcError);
    await expect(other).rejects.not.toThrow(T3AuthError);
  });
});
