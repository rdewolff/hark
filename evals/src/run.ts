// Runs the backend prompts against the cases in cases.ts: a call's backend, or a turn's.
//   OPENAI_API_KEY=… pnpm evals            (model: HARK_EVAL_MODEL, default gpt-6-luna)
//   pnpm evals --dry-run                   (checks the cases and tool setup offline)
import { readFileSync } from "node:fs";

import { MAX_STEPS as TURN_STEPS, turnInput } from "../../apps/gateway/src/brain.ts";
import { backendPrompt, turnPrompt } from "../../apps/gateway/src/prompts.ts";
import type { McpTool } from "../../apps/gateway/src/t3.ts";
import {
  type BackendTool,
  voiceTools,
  backendTools,
  DEFAULT_CONFIRM,
  DEFAULT_DIRECT,
  DEFAULT_HIDDEN,
  type FunctionTool,
} from "../../apps/gateway/src/tools.ts";
import { CASES, type EvalCase, TURN_BACKGROUND } from "./cases.ts";

const T3_TOOLS = JSON.parse(
  readFileSync(new URL("../fixtures/t3-tools-0.1.16.json", import.meta.url), "utf8"),
) as McpTool[];
const POLICY = {
  direct: new Set(DEFAULT_DIRECT),
  hidden: DEFAULT_HIDDEN,
  confirm: DEFAULT_CONFIRM,
};
/** What each mode offers the model: a turn has no call to hang up. */
const TOOLS: Record<Mode, BackendTool[]> = {
  call: backendTools(voiceTools(T3_TOOLS, "auto"), POLICY),
  turn: backendTools(voiceTools(T3_TOOLS, "auto"), POLICY, { endCall: false }),
};
const NAMES: Record<Mode, Set<string>> = {
  call: functionNames(TOOLS.call),
  turn: functionNames(TOOLS.turn),
};
const MODEL = process.env.HARK_EVAL_MODEL ?? "gpt-6-luna";
const BASE = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
/** A call's backend gets a few steps per delegation; a turn as many as the gateway gives it. */
const MAX_STEPS: Record<Mode, number> = { call: 5, turn: TURN_STEPS };

type Mode = "call" | "turn";

interface Call {
  name: string;
  args: Record<string, unknown>;
}

function functionNames(tools: BackendTool[]): Set<string> {
  return new Set(tools.flatMap((tool) => (tool.type === "function" ? [tool.name] : [])));
}

function contains(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === "object" && !Array.isArray(expected)) {
    return (
      Boolean(actual) &&
      typeof actual === "object" &&
      Object.entries(expected).every(([key, value]) =>
        contains((actual as Record<string, unknown>)[key], value),
      )
    );
  }
  return actual === expected;
}

function check(c: EvalCase, calls: Call[], reply: string): string[] {
  const failures: string[] = [];
  for (const want of c.expect.calls ?? []) {
    if (
      !calls.some(
        (call) => want.anyOf.includes(call.name) && (!want.args || contains(call.args, want.args)),
      )
    ) {
      failures.push(
        `expected a call to ${want.anyOf.join(" or ")}${want.args ? ` with ${JSON.stringify(want.args)}` : ""}`,
      );
    }
  }
  for (const name of c.expect.never ?? [])
    if (calls.some((call) => call.name === name)) failures.push(`must not call ${name}`);
  for (const [name, most] of Object.entries(c.expect.atMost ?? {})) {
    const count = calls.filter((call) => call.name === name).length;
    if (count > most) failures.push(`called ${name} ${count} times, at most ${most} allowed`);
  }
  if (c.expect.reply && !c.expect.reply.test(reply))
    failures.push(`reply ${JSON.stringify(reply)} does not match ${c.expect.reply}`);
  return failures;
}

async function respond(
  body: Record<string, unknown>,
): Promise<{ id: string; output: Array<Record<string, any>> }> {
  const response = await fetch(`${BASE}/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw new Error(`OpenAI ${response.status}: ${(await response.text()).slice(0, 400)}`);
  return (await response.json()) as { id: string; output: Array<Record<string, any>> };
}

/** The first input, as the gateway builds it for this mode. */
function firstInput(c: EvalCase): unknown {
  if ((c.mode ?? "call") === "call")
    return c.conversation.map((turn) => ({ role: turn.role, content: turn.text }));
  const request = c.conversation.at(-1)!;
  const history = c.conversation
    .slice(0, -1)
    .map((turn) => ({ role: turn.role, text: turn.text, at: new Date().toISOString() }));
  return turnInput(c.background ?? TURN_BACKGROUND, history, request.text);
}

async function run(c: EvalCase): Promise<{ calls: Call[]; reply: string }> {
  const mode = c.mode ?? "call";
  const calls: Call[] = [];
  let input = firstInput(c);
  let previous: string | undefined;
  for (let step = 0; step < MAX_STEPS[mode]; step += 1) {
    const result = await respond({
      model: MODEL,
      instructions: mode === "turn" ? turnPrompt(null) : backendPrompt(null),
      tools: TOOLS[mode],
      reasoning: { effort: "low" },
      input,
      ...(previous ? { previous_response_id: previous } : {}),
    });
    previous = result.id;
    const pending = result.output.filter((item) => item.type === "function_call");
    if (!pending.length) {
      const reply = result.output
        .filter((item) => item.type === "message")
        .flatMap((item) =>
          (item.content as Array<{ type: string; text?: string }>)
            .filter((part) => part.type === "output_text")
            .map((part) => part.text ?? ""),
        )
        .join(" ");
      return { calls, reply };
    }
    input = pending.map((item) => {
      const args = JSON.parse(item.arguments || "{}") as Record<string, unknown>;
      calls.push({ name: item.name, args });
      const output =
        item.name === "end_call"
          ? "The call ends in a few seconds. Say a very short goodbye and nothing else."
          : JSON.stringify(c.results?.[item.name] ?? {});
      return { type: "function_call_output", call_id: item.call_id, output };
    });
  }
  return { calls, reply: "" };
}

function dryRun(): number {
  let problems = 0;
  for (const mode of ["call", "turn"] as const) {
    const direct = TOOLS[mode]
      .filter((tool): tool is FunctionTool => tool.type === "function" && !tool.defer_loading)
      .map((tool) => tool.name);
    console.log(
      `${mode}: ${T3_TOOLS.length} T3 tools → ${NAMES[mode].size} functions (${direct.length} direct, ${NAMES[mode].size - direct.length} deferred)`,
    );
  }
  for (const name of DEFAULT_DIRECT) {
    if (NAMES.call.has(name)) continue;
    problems += 1;
    console.log(`✗ direct tool ${name} is not offered by T3`);
  }
  for (const c of CASES) {
    const mode = c.mode ?? "call";
    const referenced = [
      ...(c.expect.calls ?? []).flatMap((call) => call.anyOf),
      ...(c.expect.never ?? []),
      ...Object.keys(c.expect.atMost ?? {}),
      ...Object.keys(c.results ?? {}),
    ];
    const unknown = referenced.filter((name) => !NAMES[mode].has(name));
    if (mode === "turn" && c.conversation.at(-1)?.role !== "user") {
      problems += 1;
      console.log(`✗ ${c.name}: a turn ends with the user's request`);
    } else if (unknown.length) {
      problems += 1;
      console.log(`✗ ${c.name}: unknown tools ${unknown.join(", ")}`);
    } else console.log(`✓ ${c.name}`);
  }
  return problems ? 1 : 0;
}

async function main(): Promise<number> {
  if (process.argv.includes("--dry-run")) return dryRun();
  if (!process.env.OPENAI_API_KEY) {
    console.error("Set OPENAI_API_KEY to run the evals, or pass --dry-run.");
    return 2;
  }
  let failed = 0;
  for (const c of CASES) {
    try {
      const { calls, reply } = await run(c);
      const failures = check(c, calls, reply);
      if (failures.length) failed += 1;
      console.log(`${failures.length ? "✗" : "✓"} ${c.name}`);
      console.log(
        `    calls: ${calls.map((call) => `${call.name}(${JSON.stringify(call.args)})`).join(", ") || "none"}`,
      );
      if (reply) console.log(`    reply: ${reply}`);
      for (const failure of failures) console.log(`    ✗ ${failure}`);
    } catch (error) {
      failed += 1;
      console.log(`✗ ${c.name}: ${(error as Error).message}`);
    }
  }
  console.log(`\n${CASES.length - failed}/${CASES.length} passed (${MODEL})`);
  return failed ? 1 : 0;
}

process.exitCode = await main();
