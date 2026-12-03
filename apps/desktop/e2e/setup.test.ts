import { readFileSync, writeFileSync } from "node:fs";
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

const empty = { signedIn: false, openaiKey: false, setupCompleted: false } as const;

describe("first run", () => {
  it("completes setup on an empty home with T3 Code's t3 command and lands on the call screen", async () => {
    const home = await prepareHome({ openai, t3, ...empty, t3Cli: true });
    running = await launch(home);
    const { page } = running;
    await page.getByText("Talk to T3 Code out loud").waitFor();
    expect(await page.getByText("It is not affiliated with or endorsed by T3 Tools").count()).toBe(
      1,
    );
    await page.getByRole("button", { name: "Get started" }).click();

    await page.getByText("is running on this computer").waitFor();
    expect(await page.getByRole("radio", { name: /^Auto/ }).isChecked()).toBe(true);
    await page.getByRole("button", { name: "Connect" }).click();
    await page.getByText("Connected with Auto access. Hark renews this by itself.").waitFor();
    expect(t3.signIn.approvals).toEqual([{ code: "T3STUB000001", access: "auto" }]);

    await page.getByLabel("OpenAI API key").waitFor();
    await page.getByLabel("OpenAI API key").fill("sk-test");
    await page.getByRole("button", { name: "Save" }).click();

    await page.getByText("Say something. The bar should move.").waitFor();
    await page.getByRole("button", { name: "Continue anyway" }).click();

    await page.getByRole("checkbox", { name: "Start Hark when I log in" }).waitFor();
    await page.getByRole("button", { name: "Start talking" }).click();
    await page.getByRole("button", { name: "Start a voice call" }).waitFor();

    const prefs = JSON.parse(readFileSync(join(home.home, "desktop.json"), "utf8"));
    expect(prefs).toMatchObject({ setupCompleted: true, launchAtLogin: true });
    const vault = readFileSync(join(home.home, "vault.json"), "utf8");
    expect(vault).toContain("sealed:");
    expect(vault).not.toContain("sk-test");
  });

  it("offers an existing command-line setup and adopts it", async () => {
    const home = await prepareHome({ openai, t3, ...empty, cliCopy: true });
    running = await launch(home);
    const { page } = running;
    await page.getByText("Hark is already set up on this computer").waitFor();
    await page.getByText("T3 Code: connected, Auto access, 25 days left").waitFor();
    await page.getByText("OpenAI key: sk-…test").waitFor();
    await page.getByRole("button", { name: "Use this setup" }).click();
    await page.getByText("Say something. The bar should move.").waitFor();
    const credentials = JSON.parse(readFileSync(join(home.home, "credentials.json"), "utf8"));
    expect(credentials).toMatchObject({ openaiApiKey: null, t3: null });
    const vault = JSON.parse(readFileSync(join(home.home, "vault.json"), "utf8"));
    expect(vault.openaiApiKey).toMatch(/^sealed:/);
    expect(vault.t3.accessToken).toMatch(/^sealed:/);
  });

  it("says when OpenAI rejects the key", async () => {
    const home = await prepareHome({ openai, t3, openaiKey: false, setupCompleted: false });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Get started" }).click();
    await page.getByLabel("OpenAI API key").fill("sk-wrong");
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("OpenAI rejected the API key.").waitFor();
  });

  it("waits for a stopped T3 Code and continues by itself", async () => {
    const home = await prepareHome({ openai, t3, ...empty, t3Running: false, t3Cli: true });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Get started" }).click();
    await page.getByText("Open T3 Code. This step continues by itself.").waitFor();
    writeFileSync(
      join(home.t3Home, "userdata", "server-runtime.json"),
      JSON.stringify({ pid: process.pid, origin: t3.origin, serverVersion: "0.1.13" }),
    );
    await page.getByRole("button", { name: "Connect" }).waitFor({ timeout: 15_000 });
  });

  it("names a Hark pairing code pasted where a T3 Code one belongs", async () => {
    const home = await prepareHome({ openai, t3, ...empty, t3Cli: true });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Get started" }).click();
    await page.getByRole("button", { name: "Use a code instead" }).click();
    await page.getByLabel("Code from T3 Code").fill("ABCD-1234");
    await page.getByRole("button", { name: "Connect" }).click();
    await page
      .getByText("That is a Hark pairing code, for phones. This field needs a code from T3 Code.")
      .waitFor();
  });
});
