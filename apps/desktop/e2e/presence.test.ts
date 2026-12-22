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

const trayLabels = (app: LaunchedApp) =>
  app.app.evaluate(() =>
    (globalThis as any)
      .harkShell()
      .presence.tray.items.filter((item: any) => item.type !== "separator")
      .map((item: any) => `${item.label}${item.enabled ? "" : " (disabled)"}`),
  );

describe("tray, shortcuts and start at login", () => {
  it("draws the idle tray menu", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    await running.page.getByRole("button", { name: "Start a voice call" }).waitFor();
    await running.page.waitForTimeout(500);
    expect(await trayLabels(running)).toEqual([
      "Ready (disabled)",
      "Call",
      "Open Hark",
      "Pair a phone…",
      "Settings…",
      "Quit Hark",
    ]);
  });

  it("asks for setup in the tray until setup is done", async () => {
    const home = await prepareHome({ openai, t3, setupCompleted: false, signedIn: false });
    running = await launch(home);
    await running.page.getByText("Talk to T3 Code out loud").waitFor();
    await running.page.waitForTimeout(500);
    expect((await trayLabels(running))[0]).toBe("Finish setting up Hark (disabled)");
  });

  it("reports a shortcut another program holds as inactive, and takes a free one", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page, app } = running;
    await page.getByRole("button", { name: "Start a voice call" }).waitFor();
    const taken = "Control+Alt+Shift+F8";
    await app.evaluate(({ globalShortcut }, accelerator) => {
      globalShortcut.register(accelerator, () => {});
    }, taken);
    const held = await page.evaluate(
      (accelerator) =>
        (window as any).harkDesktop.prefs.set({ shortcuts: { call: accelerator, mute: null } }),
      taken,
    );
    expect(held.shortcutsActive.call).toBe(false);
    await page.getByRole("button", { name: "Settings" }).click();
    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.getByText("In use by another app").waitFor();
    const free = await page.evaluate(() =>
      (window as any).harkDesktop.prefs.set({
        shortcuts: { call: "Control+Alt+Shift+F7", mute: null },
      }),
    );
    expect(free.shortcutsActive.call).toBe(true);
  });

  it("sets the login item from the preferences, hidden, once setup is done", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page, app } = running;
    await page.getByRole("button", { name: "Start a voice call" }).waitFor();
    await page.evaluate(() => (window as any).harkDesktop.prefs.set({ launchAtLogin: true }));
    expect(await app.evaluate(() => (globalThis as any).harkShell().presence.loginItem)).toEqual({
      openAtLogin: true,
      args: ["--hidden"],
    });
  });

  it("hides on close and says so once", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const { page, app } = running;
    await page.getByRole("button", { name: "Start a voice call" }).waitFor();
    await app.evaluate(() => (globalThis as any).harkShell().window.close());
    const after = await app.evaluate(() => {
      const shell = (globalThis as any).harkShell();
      return { destroyed: shell.window.isDestroyed(), notice: shell.prefs.get().closeNoticeShown };
    });
    expect(after).toEqual({ destroyed: false, notice: true });
  });
});
