import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type FakeOpenAI,
  type FakeT3,
  launch,
  type LaunchedApp,
  prepareHome,
  startFakeOpenAI,
  startFakeT3,
  textResult,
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

/**
 * The "OpenAI peer": a second hidden window, opened from the main process, answers the app's offer
 * with a real RTCPeerConnection, sends an oscillator, and talks on the oai-events channel.
 */
async function openPeer(app: LaunchedApp): Promise<Page> {
  const next = app.app.waitForEvent("window");
  await app.app.evaluate(async ({ BrowserWindow }) => {
    const peer = new BrowserWindow({
      show: false,
      webPreferences: { backgroundThrottling: false },
    });
    await peer.loadURL("about:blank");
  });
  return next;
}

async function answerWith(peer: Page, offer: string): Promise<string> {
  return peer.evaluate(async (sdp) => {
    const w = window as unknown as Record<string, any>;
    const pc = new RTCPeerConnection();
    const audio = new AudioContext();
    const oscillator = audio.createOscillator();
    const destination = audio.createMediaStreamDestination();
    oscillator.connect(destination);
    oscillator.start();
    for (const track of destination.stream.getTracks()) pc.addTrack(track, destination.stream);
    w.received = [];
    pc.ondatachannel = (event) => {
      w.channel = event.channel;
      event.channel.onopen = () => event.channel.send(JSON.stringify({ type: "session.started" }));
      event.channel.onmessage = (message) => w.received.push(message.data);
    };
    await pc.setRemoteDescription({ type: "offer", sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await new Promise<void>((resolve) => {
      if (pc.iceGatheringState === "complete") return resolve();
      pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && resolve();
      setTimeout(resolve, 3_000);
    });
    w.pc = pc;
    return pc.localDescription!.sdp;
  }, offer);
}

describe("a call in the app", () => {
  it("connects over real WebRTC, shows captions, outlives a closed window, and hangs up on command", async () => {
    const home = await prepareHome({ openai, t3 });
    running = await launch(home);
    const app = running;
    const { page } = app;
    let peer: Page | undefined;
    openai.answer = async (offer) => {
      peer = await openPeer(app);
      return answerWith(peer, offer);
    };

    await page.getByRole("button", { name: "Start a voice call" }).click();
    await page.getByText("Listening").first().waitFor();
    expect(openai.sessions).toHaveLength(1);

    // A transcript from the voice shows as a caption.
    await peer!.evaluate(() =>
      (window as unknown as { channel: RTCDataChannel }).channel.send(
        JSON.stringify({
          type: "session.output_transcript.delta",
          delta: "Two threads are running.",
        }),
      ),
    );
    await page.getByText("Two threads are running.").waitFor();

    // The main process sees the call and keeps the machine awake.
    const during = await app.app.evaluate(() => {
      const shell = (globalThis as any).harkShell();
      return { inCall: shell.calls.inCall, awake: shell.sleep.active };
    });
    expect(during).toEqual({ inCall: true, awake: true });

    // The tray follows the call.
    const trayInCall = await app.app.evaluate(() =>
      (globalThis as any)
        .harkShell()
        .presence.tray.items.filter((item: any) => item.type !== "separator")
        .map((item: any) => item.label),
    );
    expect(trayInCall[0]).toMatch(/^On a call · (Listening|Speaking) · 0:\d\d$/);
    expect(trayInCall.slice(1)).toEqual([
      "Hang up",
      "Mute",
      "Open Hark",
      "Pair a phone…",
      "Settings…",
      "Quit Hark",
    ]);

    // Muted from the tray, the tray still says so once the 5 seconds a page report is trusted
    // have passed: the page keeps reporting during a call.
    await app.app.evaluate(() => (globalThis as any).harkShell().command("toggle-mute"));
    await page.waitForTimeout(6_500);
    expect(await app.app.evaluate(() => (globalThis as any).harkShell().calls.view().muted)).toBe(
      true,
    );
    await app.app.evaluate(() => (globalThis as any).harkShell().command("toggle-mute"));

    // Under Settings, Esc closes Settings and the call goes on.
    await app.app.evaluate(() =>
      (globalThis as any).harkShell().window.webContents.send("hark:ui.navigate", "settings"),
    );
    const settings = page.getByRole("dialog", { name: "Settings" });
    await settings.waitFor();
    await page.keyboard.press("Escape");
    await settings.waitFor({ state: "detached" });
    await page.waitForTimeout(1_000);
    expect(await app.app.evaluate(() => (globalThis as any).harkShell().calls.inCall)).toBe(true);
    expect(await peer!.evaluate(() => (window as any).pc.connectionState)).toBe("connected");

    // Closing the window hides it; the call stays connected.
    await app.app.evaluate(() => (globalThis as any).harkShell().window.close());
    await page.waitForTimeout(5_000);
    expect(await app.app.evaluate(() => (globalThis as any).harkShell().window.isVisible())).toBe(
      false,
    );
    expect(await peer!.evaluate(() => (window as any).pc.connectionState)).toBe("connected");
    const packets = await peer!.evaluate(async () => {
      let received = 0;
      ((await (window as any).pc.getStats()) as RTCStatsReport).forEach((report: any) => {
        if (report.type === "inbound-rtp" && report.kind === "audio")
          received = report.packetsReceived;
      });
      return received;
    });
    expect(packets).toBeGreaterThan(100);
    expect(await page.getByText("Two threads are running.").count()).toBe(1);

    // A hang-up command (tray or shortcut) ends it.
    await app.app.evaluate(() => (globalThis as any).harkShell().command("hang-up"));
    await page.getByRole("button", { name: "Start a voice call" }).waitFor({ timeout: 20_000 });
    const after = await app.app.evaluate(() => {
      const shell = (globalThis as any).harkShell();
      return { inCall: shell.calls.inCall, awake: shell.sleep.active };
    });
    expect(after).toEqual({ inCall: false, awake: false });
  });

  it("goes into one thread and back out, with Esc going up one level at a time", async () => {
    const at = new Date().toISOString();
    const thread = (threadId: string, title: string) => ({
      threadId,
      title,
      project: "Website",
      link: `https://app.t3.codes/threads/x/${threadId}`,
      status: "completed",
      updatedAt: at,
    });
    t3.handlers.t3_thread_read = (args) =>
      textResult({
        thread: { ...thread(String(args.threadId), "Fix the login bug"), projectId: "p1" },
        items: [{ position: 1, type: "assistant_message", text: "The cookie had expired." }],
      });
    const home = await prepareHome({ openai, t3 });
    writeFileSync(
      join(home.home, "state.json"),
      JSON.stringify({
        watch: { t1: thread("t1", "Fix the login bug"), t2: thread("t2", "Dark mode") },
      }),
    );
    running = await launch(home);
    const app = running;
    const { page } = app;
    openai.answer = async (offer) => answerWith(await openPeer(app), offer);

    // Rows only link to T3 Code until there is a call to take into a thread.
    const enter = page.getByRole("button", { name: "Enter Fix the login bug" });
    await page.getByText("Fix the login bug").waitFor();
    expect(await enter.count()).toBe(0);
    await page.getByRole("button", { name: "Start a voice call" }).click();
    await page.getByText("· all threads").waitFor();
    openai.emit({ type: "session.started", event_id: "e_started" });

    await enter.click();
    await page.getByText("· this thread only").waitFor();
    await page.getByRole("region", { name: "Inside the thread Fix the login bug" }).waitFor();
    await page.getByText("The cookie had expired.").waitFor();
    await page.getByPlaceholder("Message this thread…").waitFor();
    expect(await page.getByText("Dark mode").count()).toBe(0);
    const update = openai.received.find((event) => event.type === "session.update") as any;
    expect(update.session.delegation.responses.instructions).toContain("one thread of T3 Code");

    // Space still mutes: entering did not leave the keyboard on a button.
    await page.keyboard.press("Space");
    await page.getByText("· Muted").waitFor();
    await page.keyboard.press("Space");

    await page.keyboard.press("Escape");
    await page.getByText("· all threads").waitFor();
    await enter.waitFor();
    expect(await app.app.evaluate(() => (globalThis as any).harkShell().calls.inCall)).toBe(true);

    // The button does the same as Esc.
    await enter.click();
    await page.getByRole("button", { name: "All threads" }).click();
    await page.getByText("· all threads").waitFor();

    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Start a voice call" }).waitFor({ timeout: 20_000 });
  });
});
