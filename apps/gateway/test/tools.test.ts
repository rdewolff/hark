import { describe, expect, it, vi } from "vitest";

import { T3AuthError } from "../src/t3.ts";
import {
  voiceTools,
  backendTools,
  CallGate,
  canonicalArgs,
  DEFAULT_DIRECT,
  formatResult,
  matchesName,
  needsConfirmation,
  OUTPUT_LIMIT,
  ToolRunner,
  toolPolicy,
  truncate,
  TURN_REFUSAL_TTL_MS,
  TurnGate,
} from "../src/tools.ts";
import { SAMPLE_TOOLS, textResult } from "./fakes.ts";

const policy = toolPolicy({ direct: [], hidden: [], confirm: [] });

describe("backendTools", () => {
  const tools = backendTools(SAMPLE_TOOLS, policy);
  const byName = new Map(
    tools.flatMap((tool) => (tool.type === "function" ? [[tool.name, tool]] : [])),
  );

  it("passes T3's names, descriptions and schemas through", () => {
    expect(byName.get("t3_thread_launch")).toEqual({
      type: "function",
      name: "t3_thread_launch",
      description: "Launch a thread.",
      parameters: SAMPLE_TOOLS[1]!.inputSchema,
      strict: false,
    });
  });

  it("defers everything outside the direct list and adds tool search", () => {
    expect(byName.get("t3_thread_list")?.defer_loading).toBeUndefined();
    expect(byName.get("pull_request_list")?.defer_loading).toBe(true);
    expect(tools.at(-1)).toEqual({ type: "tool_search" });
  });

  it("drops hidden tools and $schema, and adds end_call", () => {
    expect(byName.has("delegate_task")).toBe(false);
    expect(byName.has("preview_open")).toBe(false);
    expect(byName.get("pull_request_list")?.parameters).toEqual({ type: "object", properties: {} });
    expect(byName.get("end_call")?.defer_loading).toBeUndefined();
  });

  it("leaves end_call out for turns", () => {
    const names = backendTools(SAMPLE_TOOLS, policy, { endCall: false }).flatMap((tool) =>
      tool.type === "function" ? [tool.name] : [],
    );
    expect(names).not.toContain("end_call");
    expect(names).toContain("t3_thread_launch");
  });

  it("omits tool search when nothing is deferred", () => {
    const direct = backendTools(SAMPLE_TOOLS.slice(0, 2), policy);
    expect(direct.some((tool) => tool.type === "tool_search")).toBe(false);
  });

  it("uses config lists when given", () => {
    const custom = toolPolicy({
      direct: ["pull_request_list"],
      hidden: ["t3_thread_*"],
      confirm: ["x"],
    });
    const names = backendTools(SAMPLE_TOOLS, custom).flatMap((tool) =>
      tool.type === "function" ? [tool.name] : [],
    );
    expect(names).not.toContain("t3_thread_list");
    expect(names).toContain("delegate_task");
    expect(DEFAULT_DIRECT).toContain("t3_thread_launch");
  });
});

describe("helpers", () => {
  it("filters tools that require a thread or elevated access", () => {
    const tools = [
      "t3_environment_links",
      "t3_mcp_server_update",
      "pull_request_read",
      "ci_logs",
      "t3_thread_force_stop",
      "t3_thread_send",
      "t3_pending_request",
      "t3_queue",
    ].map((name) => ({
      name,
      inputSchema: {},
      ...(name.startsWith("t3_thread_") || name === "t3_pending_request" || name === "t3_queue"
        ? { annotations: { readOnlyHint: false } }
        : {}),
    }));
    const names = (access: string) => voiceTools(tools, access).map((t) => t.name);
    expect(names("read-only")).toEqual([
      "hark_prompt_read",
      "hark_prompt_update",
      "t3_environment_links",
      // T3 lets a read-only sign-in use the actions of these that read.
      "t3_pending_request",
      "t3_queue",
    ]);
    expect(names("auto")).toContain("t3_thread_force_stop");
    expect(names("full-access")).toContain("t3_mcp_server_update");
    expect(needsConfirmation([], "hark_prompt_update", {})).toBe(true);
    expect(needsConfirmation([], "comment_on_issue", { audience: "public" })).toBe(true);
    expect(needsConfirmation([], "comment_on_issue", { audience: "internal" })).toBe(false);
    expect(needsConfirmation(policy.confirm, "t3_thread_force_stop", {})).toBe(true);
  });

  it("matches prefixes and exact names", () => {
    expect(matchesName(["html_*", "exact"], "html_preview")).toBe(true);
    expect(matchesName(["html_*", "exact"], "exactly")).toBe(false);
  });

  it("canonicalizes arguments without clientRequestId", () => {
    expect(canonicalArgs({ b: 1, a: { d: 2, c: [{ z: 1, y: 2 }] }, clientRequestId: "x" })).toBe(
      canonicalArgs({ a: { c: [{ y: 2, z: 1 }], d: 2 }, b: 1, clientRequestId: "y" }),
    );
  });

  it("matches confirm entries with and without an action", () => {
    expect(needsConfirmation(["t3_project_delete"], "t3_project_delete", {})).toBe(true);
    expect(
      needsConfirmation(["t3_thread_organize:archive"], "t3_thread_organize", { action: "pin" }),
    ).toBe(false);
    expect(
      needsConfirmation(["t3_thread_organize:archive"], "t3_thread_organize", {
        action: "archive",
      }),
    ).toBe(true);
  });

  it("formats structured results, errors and long output", () => {
    expect(formatResult(textResult({ ok: 1 })).output).toBe('{"ok":1}');
    expect(
      formatResult(textResult({ code: "capability_denied", message: "Needs full access." }, true)),
    ).toEqual({
      output: '{"error":"Needs full access."}',
      isError: true,
    });
    expect(formatResult({ content: [{ type: "text", text: "plain" }] }).output).toBe("plain");
    const long = formatResult({
      content: [{ type: "text", text: "x".repeat(OUTPUT_LIMIT + 10) }],
    }).output;
    expect(long.endsWith("…[truncated]")).toBe(true);
    expect(long.length).toBe(OUTPUT_LIMIT + "…[truncated]".length);
  });

  it("never splits a surrogate pair", () => {
    expect(truncate("ab😀cd", 3)).toBe("ab…[truncated]");
  });
});

describe("ToolRunner", () => {
  function runner(overrides: Partial<ConstructorParameters<typeof ToolRunner>[1]> = {}) {
    let now = 1_000;
    const gate = new CallGate(() => now);
    const deps = {
      callTool: vi.fn(async () => textResult({ deleted: true })),
      gate,
      onEndCall: vi.fn(),
      onActivity: vi.fn(),
      onResult: vi.fn(),
      onAuthExpired: vi.fn(),
      ...overrides,
    };
    return {
      deps,
      runner: new ToolRunner(policy, deps),
      /** The voice asks, then the user answers in a new turn. */
      speak: () => {
        gate.turn("assistant");
        gate.turn("user");
      },
      /** More user speech with no question in between, such as a late transcript. */
      userOnly: () => gate.turn("user"),
      voiceOnly: () => gate.turn("assistant"),
      tick: (ms = 1) => (now += ms),
    };
  }
  const deleteCall = { callId: "c1", name: "t3_project_delete", arguments: '{"projectId":"p1"}' };

  it("refuses a confirm-listed call until the user speaks after the refusal", async () => {
    const { runner: r, deps, speak, tick } = runner();
    expect(JSON.parse(await r.run(deleteCall))).toHaveProperty("confirmation_required");
    tick();
    // The model retrying on its own does not count as a yes.
    expect(JSON.parse(await r.run(deleteCall))).toHaveProperty("confirmation_required");
    expect(deps.callTool).not.toHaveBeenCalled();
    speak();
    expect(await r.run(deleteCall)).toBe('{"deleted":true}');
    expect(deps.callTool).toHaveBeenCalledWith("t3_project_delete", { projectId: "p1" });
    // The confirmation is used up.
    tick();
    expect(JSON.parse(await r.run(deleteCall))).toHaveProperty("confirmation_required");
  });

  it("saves only the latest prompt proposal once and never on a same-turn retry", async () => {
    const { runner: r, deps, speak } = runner();
    const edit = (args: object) =>
      r.run({ name: "hark_prompt_update", callId: "p", arguments: JSON.stringify(args) });
    expect(await edit({ confirm: true })).toContain("error");
    await edit({ base: "First", revision: "a" });
    await edit({ base: "Second", revision: "a" });
    expect(await edit({ confirm: true })).toContain("confirmation_required");
    expect(deps.callTool).not.toHaveBeenCalled();
    speak();
    await edit({ confirm: true });
    expect(deps.callTool).toHaveBeenCalledWith("hark_prompt_update", {
      base: "Second",
      revision: "a",
    });
    expect(await edit({ confirm: true })).toContain("error");
    expect(deps.callTool).toHaveBeenCalledOnce();
  });

  it("expires a prompt proposal after the first answer and disallows replaying the draft", async () => {
    const { runner: r, deps, speak } = runner();
    const edit = (args: object) =>
      r.run({ name: "hark_prompt_update", callId: "p", arguments: JSON.stringify(args) });
    const draft = { base: "French", revision: "a" };
    await edit(draft);
    speak();
    expect(await edit(draft)).toContain("confirmation_required");
    speak();
    speak();
    expect(await edit({ confirm: true })).toContain("error");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  it("does not take a late transcript of the request as a yes", async () => {
    const { runner: r, deps, userOnly } = runner();
    await r.run(deleteCall);
    userOnly();
    expect(JSON.parse(await r.run(deleteCall))).toHaveProperty("confirmation_required");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  it("keeps a yes while the user goes on and while the voice acknowledges it", async () => {
    const { runner: r, deps, speak, userOnly, voiceOnly } = runner();
    await r.run(deleteCall);
    speak(); // "Shall I delete it?" "Yes."
    userOnly(); // a pause, then "go ahead"
    voiceOnly(); // "Okay, doing that."
    expect(await r.run(deleteCall)).toBe('{"deleted":true}');
    expect(deps.callTool).toHaveBeenCalledOnce();
  });

  it("drops an answer once the conversation moves on, or after 30 seconds", async () => {
    const { runner: r, deps, speak, tick } = runner();
    await r.run(deleteCall);
    speak(); // "Shall I delete it?" "No."
    speak(); // "Okay." "What else is running?"
    expect(await r.run(deleteCall)).toContain("confirmation_required");
    speak();
    tick(30_001);
    expect(await r.run(deleteCall)).toContain("confirmation_required");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  it("asks again when the arguments changed", async () => {
    const { runner: r, deps, speak } = runner();
    await r.run(deleteCall);
    speak();
    expect(
      JSON.parse(await r.run({ ...deleteCall, arguments: '{"projectId":"p2"}' })),
    ).toHaveProperty("confirmation_required");
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  it("handles end_call, hidden tools and bad arguments locally", async () => {
    const { runner: r, deps } = runner();
    expect(await r.run({ callId: "e", name: "end_call", arguments: "" })).toMatch(/goodbye/);
    expect(deps.onEndCall).toHaveBeenCalledOnce();
    expect(
      JSON.parse(await r.run({ callId: "h", name: "delegate_task", arguments: "{}" })).error,
    ).toMatch(/not available/);
    expect(
      JSON.parse(await r.run({ callId: "b", name: "t3_thread_list", arguments: "[1]" })).error,
    ).toMatch(/JSON object/);
    expect(deps.callTool).not.toHaveBeenCalled();
  });

  it("refuses end_call when there is no call to end", async () => {
    const { runner: r } = runner({ onEndCall: undefined });
    expect(JSON.parse(await r.run({ callId: "e", name: "end_call", arguments: "{}" }))).toEqual({
      error: "There is no call to end.",
    });
  });

  it("reports activity, results and auth failures", async () => {
    const failing = runner({
      callTool: vi.fn(async () => Promise.reject(new T3AuthError("expired"))),
    });
    expect(
      JSON.parse(
        await failing.runner.run({ callId: "x", name: "t3_thread_list", arguments: "{}" }),
      ),
    ).toEqual({ error: "expired" });
    expect(failing.deps.onAuthExpired).toHaveBeenCalledOnce();
    expect(failing.deps.onActivity).toHaveBeenLastCalledWith("t3_thread_list", "failed");

    const ok = runner();
    await ok.runner.run({ callId: "y", name: "t3_thread_list", arguments: '{"allProjects":true}' });
    expect(vi.mocked(ok.deps.onActivity).mock.calls).toEqual([
      ["t3_thread_list", "running"],
      ["t3_thread_list", "done"],
    ]);
    expect(ok.deps.onResult).toHaveBeenCalledWith(
      "t3_thread_list",
      { allProjects: true },
      expect.anything(),
    );
  });
});

describe("TurnGate", () => {
  it("lets a newer draft of the base prompt replace the one before in the same turn", () => {
    const g = new TurnGate();
    const turn = g.begin(undefined);
    turn.refused('hark_prompt_update {"base":"First"}');
    turn.refused('hark_prompt_update {"base":"Second"}');
    g.delivered("t1", turn);
    expect([...g.begin("t1").pending()]).toEqual(['hark_prompt_update {"base":"Second"}']);
  });

  const key = "t3_project_delete {}";
  function gate() {
    let now = 0;
    return { gate: new TurnGate(() => now), advance: (ms: number) => (now += ms) };
  }
  /** Turn "t1" refuses the call, and its reply is delivered. */
  function asked(g: TurnGate) {
    const t1 = g.begin(undefined);
    t1.refused(key);
    g.delivered("t1", t1);
  }

  it("confirms a refused call once, in the request that answers the turn that asked", () => {
    const { gate: g } = gate();
    asked(g);
    const t2 = g.begin("t1");
    expect(t2.confirmed(key)).toBe(true);
    // The yes is used up, inside the turn and after it.
    expect(t2.confirmed(key)).toBe(false);
    expect(g.begin("t1").confirmed(key)).toBe(false);
  });

  it("never confirms inside the turn that refused, even after a retry", () => {
    const { gate: g } = gate();
    const t1 = g.begin(undefined);
    t1.refused(key);
    expect(t1.confirmed(key)).toBe(false);
    t1.refused(key);
    expect(t1.confirmed(key)).toBe(false);
  });

  it("uses the question up in the answering turn, whether or not it makes the call", () => {
    const { gate: g } = gate();
    asked(g);
    // "No, leave it": no call, and the turn's reply asks nothing.
    const t2 = g.begin("t1");
    g.delivered("t2", t2);
    expect(g.begin("t1").confirmed(key)).toBe(false);
    expect(g.begin("t2").confirmed(key)).toBe(false);
  });

  it("confirms nothing for a request that answers nothing, or another turn", () => {
    const { gate: g } = gate();
    asked(g);
    expect(g.begin(undefined).confirmed(key)).toBe(false);
    expect(g.begin("t-unknown").confirmed(key)).toBe(false);
    // Those did not use the question up.
    expect(g.begin("t1").confirmed(key)).toBe(true);
  });

  it("does not count a turn whose reply was not delivered", () => {
    const { gate: g } = gate();
    g.begin(undefined).refused(key);
    expect(g.begin("t1").confirmed(key)).toBe(false);
  });

  it("forgets a question after a few minutes", () => {
    const { gate: g, advance } = gate();
    asked(g);
    advance(TURN_REFUSAL_TTL_MS + 1);
    expect(g.begin("t1").confirmed(key)).toBe(false);
  });
});
