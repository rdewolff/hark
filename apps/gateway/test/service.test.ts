import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createStaticApp } from "../src/server.ts";
import { parseListen, runDoctor, startGateway } from "../src/service.ts";
import { ConfigSchema, CredentialStore } from "../src/state.ts";

function webRoot(): string {
  const web = mkdtempSync(join(tmpdir(), "hark-web-"));
  mkdirSync(join(web, "assets"));
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Hark</title>");
  writeFileSync(join(web, "assets", "app.js"), "console.log(1)");
  return web;
}

describe("createStaticApp", () => {
  it("serves the page and answers the API with 503 gateway_down", async () => {
    const app = createStaticApp(webRoot());
    const page = await app.request("/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<title>Hark</title>");
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect((await app.request("/assets/app.js")).status).toBe(200);
    const state = await app.request("/v1/state");
    expect(state.status).toBe(503);
    expect(await state.json()).toMatchObject({ error: { code: "gateway_down" } });
  });
});

describe("startGateway", () => {
  it("listens, reports host and instance in health, and stops", async () => {
    const home = mkdtempSync(join(tmpdir(), "hark-svc-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ listen: "127.0.0.1:0" }));
    const running = await startGateway({ home, env: {}, host: "app", requireListen: true });
    try {
      expect(running.listen()).toMatchObject({ ok: true, error: null });
      const health = (await (await running.app.request("/v1/health")).json()) as Record<
        string,
        unknown
      >;
      expect(health).toMatchObject({ ok: true, host: "app", instance: running.gateway.instance });
      expect(running.gateway.snapshot().host).toBe("app");
    } finally {
      await running.stop();
    }
  });

  it("fails without its port when the port is required, and keeps going when it is not", async () => {
    const home = mkdtempSync(join(tmpdir(), "hark-svc-"));
    const first = await startGateway({
      home,
      env: {},
      host: "cli",
      requireListen: true,
      override: { listen: "127.0.0.1:0" },
      persist: false,
    });
    const { createServer } = await import("node:net");
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as { port: number }).port;
    try {
      const other = mkdtempSync(join(tmpdir(), "hark-svc-"));
      await expect(
        startGateway({
          home: other,
          env: {},
          host: "cli",
          requireListen: true,
          override: { listen: `127.0.0.1:${port}` },
          persist: false,
        }),
      ).rejects.toThrow(/already in use/);
      const app = await startGateway({
        home: other,
        env: {},
        host: "app",
        requireListen: false,
        override: { listen: `127.0.0.1:${port}` },
        persist: false,
      });
      expect(app.listen()).toEqual({ address: `127.0.0.1:${port}`, ok: false, error: "in_use" });
      const moved = await app.relisten("127.0.0.1:0");
      expect(moved.ok).toBe(true);
      await app.stop();
    } finally {
      blocker.close();
      await first.stop();
    }
  });

  it("the app runs without a listener when its address is not this computer's", async () => {
    const home = mkdtempSync(join(tmpdir(), "hark-svc-"));
    // 192.0.2.0/24 is reserved for documentation: no interface has it.
    const app = await startGateway({
      home,
      env: {},
      host: "app",
      requireListen: false,
      override: { listen: "192.0.2.1:3774" },
      persist: false,
    });
    try {
      expect(app.listen()).toEqual({ address: "192.0.2.1:3774", ok: false, error: "unavailable" });
      // Two changes at once end with one listener, at the address asked for last.
      const [, second] = await Promise.all([
        app.relisten("127.0.0.1:0"),
        app.relisten("127.0.0.1:0"),
      ]);
      expect(second.ok).toBe(true);
      expect(app.listen()).toEqual(second);
      const health = await fetch(`http://${second.address}/v1/health`);
      expect(health.status).toBe(200);
    } finally {
      await app.stop();
    }
  });

  it("parses listen addresses", () => {
    expect(parseListen("127.0.0.1:3774")).toEqual({ host: "127.0.0.1", port: 3774 });
    expect(parseListen("4000")).toEqual({ host: "127.0.0.1", port: 4000 });
    expect(parseListen("[::1]:4000")).toEqual({ host: "::1", port: 4000 });
    expect(() => parseListen("x:y")).toThrow(/Invalid listen/);
  });
});

describe("runDoctor", () => {
  it("returns the checks as data", async () => {
    const home = mkdtempSync(join(tmpdir(), "hark-doc-"));
    const result = await runDoctor({
      home,
      env: { T3CODE_HOME: join(home, "no-t3") },
      config: ConfigSchema.parse({}),
      credentials: new CredentialStore(home),
      webBuilt: false,
    });
    expect(result.ok).toBe(false);
    expect(result.checks.map((check) => [check.id, check.level])).toEqual([
      ["openai", "fail"],
      ["t3", "fail"],
      ["t3_sign_in", "fail"],
      ["web", "warn"],
      ["public_url", "warn"],
      ["devices", "pass"],
    ]);
    expect(result.checks[0]?.text).toBe(
      "OpenAI API key: missing (set OPENAI_API_KEY or run `hark login`)",
    );
  });
});
