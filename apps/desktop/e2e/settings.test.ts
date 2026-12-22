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
  it("saves and resets a custom base prompt", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page } = running;
    const sheet = page.getByRole("dialog", { name: "Settings" });
    const editor = sheet.getByRole("textbox", { name: "Base prompt" });
    const open = async () => {
      await page.getByRole("button", { name: "Settings" }).click();
      await sheet.getByRole("button", { name: "Assistant" }).click({ timeout: 5_000 });
      await editor.waitFor();
    };
    await open();
    await editor.fill("Use French.\nKeep replies short.");
    await sheet.getByRole("button", { name: "Save prompt" }).click();
    await sheet.getByText("Prompt saved.").waitFor();
    await sheet.getByRole("button", { name: "Close Settings" }).click();
    await open();
    expect(await editor.inputValue()).toBe("Use French.\nKeep replies short.");
    await sheet.getByRole("button", { name: "Reset to default" }).click();
    await sheet.getByText("Default prompt restored.").waitFor();
    expect(await editor.inputValue()).toBe("");
  });

  it("opens one category at a time in compact and wide windows", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page } = running;
    await page.setViewportSize({ width: 360, height: 520 });
    await page.getByRole("button", { name: "Settings" }).click();
    const sheet = page.getByRole("dialog", { name: "Settings" });
    const navigation = sheet.getByRole("navigation", { name: "Settings sections" });
    const audio = navigation.getByRole("button", { name: "Audio" });
    await audio.waitFor({ timeout: 5_000 });
    expect(await sheet.getByRole("combobox", { name: "Microphone" }).count()).toBe(0);

    await audio.click();
    await sheet.getByRole("heading", { name: "Audio", exact: true }).waitFor();
    await sheet.getByRole("combobox", { name: "Microphone" }).waitFor();
    await navigation.waitFor({ state: "hidden" });
    await sheet.getByRole("button", { name: "Back to settings" }).click();
    await audio.waitFor();
    expect(await audio.evaluate((button) => button === document.activeElement)).toBe(true);

    await page.setViewportSize({ width: 840, height: 650 });
    await navigation.getByRole("button", { name: "OpenAI" }).click();
    const heading = sheet.getByRole("heading", { name: "OpenAI", exact: true });
    await heading.waitFor();
    expect(await navigation.isVisible()).toBe(true);
    expect((await heading.boundingBox())!.x).toBeGreaterThan(
      (await navigation.boundingBox())!.width,
    );
    expect(await sheet.getByRole("combobox", { name: "Microphone" }).count()).toBe(0);
    expect(await sheet.getByRole("button", { name: "Back to settings" }).count()).toBe(0);
  });

  it("shows the connection and the key, edits call settings, runs the checks", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page } = running;
    await page.getByRole("button", { name: "Settings" }).click();
    const sheet = page.getByRole("dialog", { name: "Settings" });
    await sheet.getByRole("button", { name: "T3 Code", exact: true }).click();
    await sheet.getByText("Auto access").waitFor();
    await sheet.getByRole("button", { name: "Back to settings" }).click();
    await sheet.getByRole("button", { name: "OpenAI", exact: true }).click();
    await sheet.getByText("in the system keychain").waitFor();
    await sheet.getByRole("button", { name: "Back to settings" }).click();
    await sheet.getByRole("button", { name: "Calls", exact: true }).click();

    await sheet.getByRole("radio", { name: "Every thread" }).check();
    await page.waitForTimeout(500);
    expect(JSON.parse(readFileSync(join(home.home, "config.json"), "utf8")).announce).toBe("all");

    await sheet.getByRole("button", { name: "Back to settings" }).click();
    await sheet.getByRole("button", { name: "About", exact: true }).click();
    await sheet.getByText("This build doesn't update itself.").waitFor();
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
    await page
      .getByRole("dialog", { name: "Settings" })
      .getByRole("button", { name: "T3 Code", exact: true })
      .click();
    await page.getByRole("button", { name: "Disconnect" }).click();
    await page.getByText("What may voice do?").waitFor();
    // Signing out ends the token at T3 Code.
    expect(t3.signIn.revoked).toEqual(["t3-token"]);
  });

  it.runIf(process.platform === "darwin")(
    "tracks window visibility in the Dock and remembers opting out on restart",
    async () => {
      const home = await prepareHome({ openai, t3, showInDock: true });
      running = await launch(home);
      const { page, app } = running;
      const dockVisible = () => app.evaluate(({ app }) => app.dock?.isVisible());
      // macOS takes up to about a second to drop the icon: longer than a poll waits by default.
      const dock = () => expect.poll(dockVisible, { timeout: 5_000 });
      await page.getByRole("button", { name: "Settings" }).waitFor();
      expect(await dockVisible()).toBe(false);
      const show = () => app.evaluate(() => (globalThis as any).harkShell().window.show());
      await show();
      await dock().toBe(true);
      await app.evaluate(({ app }) => app.hide());
      await dock().toBe(false);
      await show();
      await dock().toBe(true);
      // Minimized, the window lives in the Dock, and Hark stays there with it.
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.minimize());
      await page.waitForTimeout(1_500);
      expect(await dockVisible()).toBe(true);
      await show();
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
      await dock().toBe(false);
      await show();
      await dock().toBe(true);

      await page.getByRole("button", { name: "Settings" }).click();
      await page.getByRole("button", { name: "General", exact: true }).click();
      const checkbox = page.getByRole("checkbox", { name: "Show Hark in the Dock" });
      await checkbox.waitFor({ timeout: 5_000 });
      expect(await checkbox.isChecked()).toBe(true);
      expect(await dockVisible()).toBe(true);

      await checkbox.click();
      await expect.poll(() => checkbox.isChecked()).toBe(false);
      await dock().toBe(false);
      await checkbox.click();
      await expect.poll(() => checkbox.isChecked()).toBe(true);
      await dock().toBe(true);
      await checkbox.click();
      await expect.poll(() => checkbox.isChecked()).toBe(false);
      await dock().toBe(false);

      await running.close();
      running = await launch(home);
      expect(await running.app.evaluate(({ app }) => app.dock?.isVisible())).toBe(false);
      await running.page.getByRole("button", { name: "Settings" }).waitFor();
      await running.app.evaluate(() => (globalThis as any).harkShell().presence.act("settings"));
      await running.page.getByRole("button", { name: "General", exact: true }).click();
      const reopened = running.page.getByRole("checkbox", { name: "Show Hark in the Dock" });
      await reopened.waitFor();
      expect(await reopened.isChecked()).toBe(false);
      expect(
        await running.app.evaluate(({ app, BrowserWindow }) => ({
          dock: app.dock?.isVisible(),
          window: BrowserWindow.getAllWindows()[0]?.isVisible(),
        })),
      ).toEqual({ dock: false, window: true });
    },
  );
});
