import { describe, expect, it } from "vitest";

import type { Turn } from "../src/state.ts";
import { TurnBuilder } from "../src/turns.ts";

describe("TurnBuilder", () => {
  it("joins deltas of one speaker and splits on speaker change or a long pause", () => {
    const turns: Turn[] = [];
    const builder = new TurnBuilder((turn) => turns.push(turn));
    builder.push("user", "Start a", 0);
    builder.push("user", " thread", 500);
    builder.push("assistant", "On it.", 900);
    builder.push("assistant", " Done", 4_000);
    builder.push("assistant", "   ", 4_100);
    builder.flush();
    expect(turns.map(({ role, text }) => [role, text])).toEqual([
      ["user", "Start a thread"],
      ["assistant", "On it."],
      ["assistant", "Done"],
    ]);
    builder.flush();
    expect(turns).toHaveLength(3);
  });
});
