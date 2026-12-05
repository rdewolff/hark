import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type FakeOpenAI,
  type FakeT3,
  launch,
  type LaunchedApp,
  prepareHome,
  startFakeOpenAI,
  startFakeT3,
} from "./harness.ts";

let openai: FakeOpenAI;
let t3: FakeT3;
let running: LaunchedApp | undefined;

beforeEach(async () => {
  openai = await startFakeOpenAI();
  t3 = await startFakeT3();
});
afterEach(async () => {
  await running?.close();
  running = undefined;
  await openai.close();
  await t3.close();
});

describe("Settings", () => {
  it("shows the connection and the key, edits call settings, runs the checks", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Settings" }).click();
    const sheet = page.getByRole("dialog", { name: "Settings" });
    await sheet.getByText("Auto access").waitFor();
    await sheet.getByText("in the system keychain").waitFor();
    await sheet.getByText("This build doesn't update itself.").waitFor();

    await sheet.getByRole("radio", { name: "Every thread" }).check();
    await page.waitForTimeout(500);
    expect(JSON.parse(readFileSync(join(home.home, "config.json"), "utf8")).announce).toBe("all");

    await sheet.getByRole("button", { name: "Run checks" }).click();
    await sheet.getByRole("list", { name: "Checks" }).getByText("T3 Code tools:").waitFor();

    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Start a voice call" }).waitFor();
  });

  it("reopens setup when the T3 Code connection is removed", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Disconnect" }).click();
    await page.getByText("What may voice do?").waitFor();
    // Signing out ends the token at T3 Code.
    expect(t3.signIn.revoked).toEqual(["t3-token"]);
  });
});
