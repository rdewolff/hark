import type { BrowserWindow } from "electron";
import { log } from "@hark/gateway/lib";

/**
 * `Hark --self-test`: the gateway on a temporary home and a free port, the page in a hidden window,
 * and the checks of the spike: the API through the scheme, the first stream events, and a loopback
 * WebRTC call on Chromium's fake capture device. Runs once the page has loaded. Prints one JSON object; the caller exits 0 or 1.
 * CI runs it against the packaged app, which Playwright cannot drive once the inspect fuse is off.
 */
export async function runSelfTest(
  window: BrowserWindow,
): Promise<{ ok: boolean } & Record<string, unknown>> {
  const evaluate = <T>(source: string): Promise<T> =>
    window.webContents.executeJavaScript(`(async () => { ${source} })()`, true) as Promise<T>;
  const result: Record<string, unknown> = {
    versions: {
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
    },
  };
  const checks: Record<string, boolean> = {};
  try {
    log.info("self-test: page");
    result.page = await evaluate(`
      for (let i = 0; i < 100 && !document.getElementById("root")?.childElementCount; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 100));
      return {
        origin: location.origin,
        isSecureContext,
        title: document.title,
        rendered: (document.getElementById("root")?.childElementCount ?? 0) > 0,
        bridge: typeof window.harkDesktop === "object",
        media: typeof navigator.mediaDevices?.getUserMedia === "function",
        peer: typeof RTCPeerConnection === "function",
      };
    `);
    const page = result.page as Record<string, unknown>;
    checks.page =
      page.origin === "hark-app://app" &&
      page.isSecureContext === true &&
      page.rendered === true &&
      page.bridge === true &&
      page.media === true &&
      page.peer === true;

    log.info("self-test: api");
    result.api = await evaluate(`
      const state = await fetch("/v1/state");
      const body = await state.json();
      const admin = await fetch("/v1/admin/status");
      return { status: state.status, host: body.host, version: body.version, admin: admin.status };
    `);
    const api = result.api as Record<string, unknown>;
    checks.api = api.status === 200 && api.host === "app" && api.admin === 200;

    log.info("self-test: events");
    result.events = await evaluate(`
      return await new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        const done = () => {
          const events = [...(xhr.responseText ?? "").matchAll(/^event: (\\w+)$/gm)].map((m) => m[1]);
          if (events.length >= 3) { clearTimeout(timer); xhr.abort(); resolve(events.slice(0, 3)); }
        };
        const timer = setTimeout(() => { xhr.abort(); resolve([]); }, 10000);
        xhr.onprogress = done;
        xhr.onreadystatechange = done;
        xhr.open("GET", "/v1/events");
        xhr.send();
      });
    `);
    checks.events = JSON.stringify(result.events) === JSON.stringify(["threads", "inbox", "call"]);

    log.info("self-test: webrtc");
    result.webrtc = await evaluate(`
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const caller = new RTCPeerConnection();
      const callee = new RTCPeerConnection();
      for (const track of mic.getAudioTracks()) caller.addTrack(track, mic);
      const channel = caller.createDataChannel("oai-events");
      const received = [];
      callee.ondatachannel = (event) => { event.channel.onmessage = (m) => event.channel.send("echo:" + m.data); };
      channel.onmessage = (m) => received.push(m.data);
      caller.onicecandidate = (e) => e.candidate && callee.addIceCandidate(e.candidate);
      callee.onicecandidate = (e) => e.candidate && caller.addIceCandidate(e.candidate);
      const offer = await caller.createOffer();
      await caller.setLocalDescription(offer);
      await callee.setRemoteDescription(offer);
      const answer = await callee.createAnswer();
      await callee.setLocalDescription(answer);
      await caller.setRemoteDescription(answer);
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the data channel did not open")), 10000);
        channel.onopen = () => { clearTimeout(timer); resolve(); };
      });
      channel.send("ping");
      await new Promise((resolve) => setTimeout(resolve, 2000));
      let packets = 0;
      (await callee.getStats()).forEach((r) => { if (r.type === "inbound-rtp" && r.kind === "audio") packets = r.packetsReceived; });
      const out = { connection: caller.connectionState, echo: received, packets, visibility: document.visibilityState };
      caller.close(); callee.close(); mic.getTracks().forEach((t) => t.stop());
      return out;
    `);
    const webrtc = result.webrtc as Record<string, unknown>;
    checks.webrtc =
      webrtc.connection === "connected" &&
      JSON.stringify(webrtc.echo) === JSON.stringify(["echo:ping"]) &&
      Number(webrtc.packets) > 20;
  } catch (error) {
    result.error = (error as Error).message;
  }
  result.checks = checks;
  const ok =
    !result.error && ["page", "api", "events", "webrtc"].every((name) => checks[name] === true);
  return { ok, ...result };
}
