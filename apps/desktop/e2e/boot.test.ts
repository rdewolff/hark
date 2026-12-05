import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type FakeOpenAI,
  type FakeT3,
  holder,
  holdLock,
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

describe("boot", () => {
  it("opens on the call screen, with no pairing", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Start a voice call" }).waitFor();
    expect(await page.evaluate(() => location.origin)).toBe("hark-app://app");
    expect(await page.getByText("Pair this device").count()).toBe(0);
    expect(await page.getByRole("button", { name: "Settings" }).count()).toBe(1);
    // The TCP listener serves phones on the prepared port, with today's rules.
    const health = (await (await fetch(`http://127.0.0.1:${home.port}/v1/health`)).json()) as {
      host: string;
    };
    expect(health.host).toBe("app");
    expect((await fetch(`http://127.0.0.1:${home.port}/v1/state`)).status).toBe(401);
    expect((await fetch(`http://127.0.0.1:${home.port}/v1/admin/status`)).status).toBe(404);
  });

  it("shows the blocked screen under a held lock, and Try again recovers once it is gone", async () => {
    const home = await prepareHome({ openai, t3 });
    const other = holder();
    try {
      holdLock(home.home, other.pid!);
      running = await launch(home);
      const { page } = running;
      await page.getByText("Hark is already running in the background").waitFor();
      expect(await page.getByText(`kill ${other.pid}`).count()).toBe(1);
      await page.getByRole("button", { name: "Try again" }).click();
      await page.waitForTimeout(500);
      expect(await page.getByText("Hark is already running in the background").count()).toBe(1);
      rmSync(join(home.home, "gateway.lock"));
      await page.getByRole("button", { name: "Try again" }).click();
      await page.getByRole("button", { name: "Start a voice call" }).waitFor();
    } finally {
      other.kill();
    }
  });

  it("stops the other gateway on request and continues", async () => {
    const home = await prepareHome({ openai, t3 });
    const other = holder();
    holdLock(home.home, other.pid!);
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Stop it and continue" }).click();
    await page.getByRole("button", { name: "Start a voice call" }).waitFor({ timeout: 15_000 });
    expect(other.exitCode !== null || other.signalCode !== null).toBe(true);
    const lock = JSON.parse(
      (await import("node:fs")).readFileSync(join(home.home, "gateway.lock"), "utf8"),
    );
    expect(lock.host).toBe("app");
  });

  it("shows a file it cannot read", async () => {
    const home = await prepareHome({ openai, t3, config: { announce: "loud" } });
    running = await launch(home);
    await running.page.getByText("Hark can't read config.json").waitFor();
    expect(existsSync(join(home.home, "gateway.lock"))).toBe(false);
  });
});
