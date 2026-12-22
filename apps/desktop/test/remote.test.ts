import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { remoteClient } from "../src/remote.ts";

it("pairs once, keeps the device token on the host origin, and serves UI assets locally", async () => {
  const home = mkdtempSync(join(tmpdir(), "hark-client-"));
  const path = join(home, "remote.json");
  const origin = "https://studio.example:8444";
  const sealer = {
    seal: (p: string) => Buffer.from(p).toString("base64"),
    open: (s: string) => Buffer.from(s, "base64").toString(),
  };
  const assets = { fetch: () => new Response("bundled") };
  const requests: string[] = [];
  const send: typeof fetch = async (url, init) => {
    requests.push(String(url));
    expect(init?.redirect).toBe("error");
    if (url === origin + "/v1/pair") return Response.json({ token: "device-secret" });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer device-secret");
    return Response.json({ ok: true });
  };
  const request = (url: string) => new Request("http://app" + url);
  try {
    expect(remoteClient(home, sealer, assets, send)).toBeUndefined();
    writeFileSync(path, JSON.stringify({ origin: origin + "/", code: "ABCD1234" }));
    await remoteClient(home, sealer, assets, send)!.start();
    const saved = readFileSync(path, "utf8");
    expect(saved).not.toMatch(/device-secret|ABCD1234/);
    const client = remoteClient(home, sealer, assets, send)!;
    await client.start();
    expect(await (await client.fetch(request("/"))).text()).toBe("bundled");
    expect((await client.fetch(request("/v1/admin/status"))).status).toBe(404);
    expect((await client.fetch(request("/v1/state"))).status).toBe(200);
    expect((await client.fetch(request("/v1/calls/live_1/focus"))).status).toBe(200);
    expect((await client.fetch(request("/v1/calls/live_1/other"))).status).toBe(404);
    writeFileSync(path, saved.replace("studio.example", "other.example"));
    expect(
      (await remoteClient(home, sealer, assets, send)!.fetch(request("/v1/state"))).status,
    ).toBe(401);
    expect(requests).toEqual([
      origin + "/v1/pair",
      origin + "/v1/state",
      origin + "/v1/calls/live_1/focus",
    ]);
    writeFileSync(path, JSON.stringify({ origin: "http://studio.example" }));
    expect(() => remoteClient(home, sealer, assets, send)).toThrow(/HTTPS/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
