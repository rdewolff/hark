/**
 * End to end against a real T3 Code server, with OpenAI replaced by the scripted fake.
 * Opt-in, because it starts a real agent run:
 *
 *   HARK_E2E_T3_ORIGIN=http://127.0.0.1:3791 HARK_E2E_T3_TOKEN=… HARK_E2E_PROJECT_ID=… \
 *   HARK_E2E_MODEL='{"instanceId":"codex","model":"gpt-6-luna"}' pnpm vitest run test/real-t3.test.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { Gateway } from "../src/gateway.ts";
import { ConfigSchema, CredentialStore } from "../src/state.ts";
import { type FakeOpenAI, startFakeOpenAI, waitFor } from "./fakes.ts";

const origin = process.env.HARK_E2E_T3_ORIGIN;
const token = process.env.HARK_E2E_T3_TOKEN;
const projectId = process.env.HARK_E2E_PROJECT_ID;
const model = process.env.HARK_E2E_MODEL;

describe.runIf(origin && token && projectId && model)("real T3 Code", () => {
  let openai: FakeOpenAI;
  let gateway: Gateway;

  beforeAll(async () => {
    openai = await startFakeOpenAI();
    const home = mkdtempSync(join(tmpdir(), "hark-e2e-"));
    new CredentialStore(home).update((c) => ({
      ...c,
      openaiApiKey: "sk-test",
      t3: {
        origin: origin!,
        accessToken: token!,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        clientId: "e2e",
        access: "auto",
      },
    }));
    gateway = new Gateway({
      config: ConfigSchema.parse({ live: { baseUrl: openai.baseUrl }, t3Origin: origin }),
      home,
      env: {},
    });
    gateway.start();
  });

  afterAll(async () => {
    await gateway.stop();
    await openai.close();
  });

  it("launches a thread by voice and announces its result in the call", async () => {
    const { callId } = await gateway.startCall("offer", "e2e");
    const tools = (
      (openai.sessions[0]!.body.session as any).delegation.responses.tools as Array<{
        name?: string;
      }>
    ).map((t) => t.name);
    expect(tools).toContain("t3_thread_launch");
    await waitFor(() => openai.attachCount() === 1);
    openai.emit({ type: "session.started", event_id: "s" });

    const args = {
      projectId,
      title: "Hark e2e",
      message: "Reply with exactly the word READY. Do not use any tools.",
      modelSelection: JSON.parse(model!),
    };
    openai.emit({
      type: "response.event",
      event_id: "a",
      delegation_id: "d",
      event: { type: "response.created", response: { id: "r" } },
    });
    openai.emit({
      type: "response.event",
      event_id: "b",
      delegation_id: "d",
      event: {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          call_id: "c1",
          name: "t3_thread_launch",
          arguments: JSON.stringify(args),
        },
      },
    });
    openai.emit({
      type: "response.event",
      event_id: "c",
      delegation_id: "d",
      event: { type: "response.completed", response: { id: "r" } },
    });

    const output = await waitFor(
      () => openai.received.find((e) => e.type === "response.item.create"),
      30_000,
    );
    const launched = JSON.parse((output.item as { output: string }).output) as { threadId: string };
    expect(launched.threadId).toBeTruthy();
    expect(gateway.threads.get(launched.threadId)?.status).toBe("running");

    const said = await waitFor(
      () => openai.received.find((e) => e.type === "session.commentary.append"),
      120_000,
    );
    expect(said.content).toMatch(/^Thread "Hark e2e" in .+ completed\. Its last message: READY/);
    expect(gateway.threads.get(launched.threadId)?.status).toBe("completed");
    await gateway.endCall(callId);
  }, 180_000);
});
