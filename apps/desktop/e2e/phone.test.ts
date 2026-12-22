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

describe("pairing a phone", () => {
  it("pairs through the TCP listener with the code from the sheet, which then shows the device", async () => {
    const home = await prepareHome({ openai, t3 });
    // The phone address would be Tailscale's HTTPS one; here the listener itself stands in.
    const { writeFileSync, readFileSync } = await import("node:fs");
    const configPath = `${home.home}/config.json`;
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    writeFileSync(
      configPath,
      JSON.stringify({ ...config, publicUrl: `http://127.0.0.1:${home.port}` }),
    );
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Pair a phone" }).click();
    const code = (await page.getByLabel("Pairing code").textContent())!.trim();
    expect(code).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    await page.getByAltText(/QR code for http:\/\/127\.0\.0\.1:\d+$/).waitFor();

    const paired = await fetch(`http://127.0.0.1:${home.port}/v1/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, device: "Safari on iOS" }),
    });
    expect(paired.status).toBe(200);
    const { token } = (await paired.json()) as { token: string };
    await page.getByText("Paired: Safari on iOS").waitFor({ timeout: 10_000 });

    // The phone uses its token over TCP; the admin routes stay closed to it.
    const state = await fetch(`http://127.0.0.1:${home.port}/v1/state`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(((await state.json()) as { host: string }).host).toBe("app");
    const admin = await fetch(`http://127.0.0.1:${home.port}/v1/admin/devices`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(admin.status).toBe(404);

    // Esc closes the sheet. Settings lists the phone, and revokes it.
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Pair a phone" }).waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "Phone", exact: true }).click();
    await page.getByText("Safari on iOS").waitFor();
    await page.getByRole("button", { name: "Revoke" }).click();
    await page.getByText("None yet.").waitFor();
    const after = await fetch(`http://127.0.0.1:${home.port}/v1/state`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(after.status).toBe(401);
  });

  it("asks for a phone address first when there is none", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Pair a phone" }).click();
    await page.getByText("First, give your phones an HTTPS address for this computer.").waitFor();
    await page.getByText("Tailscale is the simplest way").waitFor();
  });
});
