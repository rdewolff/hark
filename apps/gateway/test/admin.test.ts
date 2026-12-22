import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createPairingCode } from "../src/devices.ts";
import { type RunningGateway, startGateway } from "../src/service.ts";
import { CredentialStore } from "../src/state.ts";
import { fakeSealer, type FakeOpenAI, startFakeOpenAI } from "./fakes.ts";

const TRUSTED = { trusted: true as const };
let openai: FakeOpenAI;
let home: string;
let running: RunningGateway;
let sealer: ReturnType<typeof fakeSealer>;

const json = (body: unknown) => ({
  body: JSON.stringify(body),
  headers: { "content-type": "application/json" },
});

async function admin(path: string, init: RequestInit = {}) {
  return running.app.request(`/v1/admin${path}`, init, TRUSTED);
}

beforeEach(async () => {
  openai = await startFakeOpenAI();
  home = mkdtempSync(join(tmpdir(), "hark-admin-"));
  writeFileSync(
    join(home, "config.json"),
    JSON.stringify({ listen: "127.0.0.1:0", live: { baseUrl: openai.baseUrl }, voice: "x" }),
  );
  sealer = fakeSealer();
  running = await startGateway({
    home,
    env: { T3CODE_HOME: join(home, "no-t3") },
    host: "app",
    requireListen: false,
    sealer,
    persist: false,
    appOptions: { heartbeatMs: 20, streamMaxMs: 300 },
  });
});

afterEach(async () => {
  await running.stop();
  await openai.close();
});

async function pairDevice(): Promise<string> {
  const { code } = createPairingCode(running.gateway.credentials);
  const response = await running.app.request("/v1/pair", {
    method: "POST",
    ...json({ code, device: "Phone" }),
  });
  return ((await response.json()) as { token: string }).token;
}

describe("trusted requests", () => {
  it("need no token, and only the scheme's env makes a request trusted", async () => {
    expect((await running.app.request("/v1/state", {}, TRUSTED)).status).toBe(200);
    expect((await running.app.request("/v1/state")).status).toBe(401);
    // Headers cannot make a request trusted.
    expect(
      (await running.app.request("/v1/state", { headers: { trusted: "true", "x-trusted": "1" } }))
        .status,
    ).toBe(401);
    // A cross-origin header is ignored for the app's own window.
    expect(
      (
        await running.app.request(
          "http://app/v1/state",
          { headers: { origin: "https://evil.example" } },
          TRUSTED,
        )
      ).status,
    ).toBe(200);
  });

  it("answers every admin route with 404 without it, even with a device token", async () => {
    const token = await pairDevice();
    const routes: Array<[string, string]> = [
      ["GET", "/status"],
      ["PUT", "/openai-key"],
      ["DELETE", "/openai-key"],
      ["POST", "/credentials/adopt"],
      ["DELETE", "/credentials/cli-copy"],
      ["POST", "/pairing-codes"],
      ["GET", "/devices"],
      ["DELETE", "/devices/x"],
      ["GET", "/config"],
      ["PATCH", "/config"],
      ["POST", "/t3/sign-in"],
      ["POST", "/t3/sign-out"],
      ["GET", "/remote"],
      ["POST", "/remote/tailscale"],
      ["DELETE", "/remote/tailscale"],
      ["POST", "/doctor"],
    ];
    for (const [method, path] of routes) {
      for (const headers of [{}, { authorization: `Bearer ${token}` }]) {
        const response = await running.app.request(`/v1/admin${path}`, {
          method,
          headers,
          ...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
        });
        expect([method, path, response.status]).toEqual([method, path, 404]);
      }
    }
    expect((await admin("/status")).status).toBe(200);
  });

  it("keeps a trusted event stream without a token", async () => {
    const response = await running.app.request("/v1/events", {}, TRUSTED);
    expect(response.status).toBe(200);
    setTimeout(
      () => running.gateway.hub.emit({ type: "notice", level: "info", text: "still here" }),
      100,
    );
    const text = await response.text();
    expect(text).toContain("still here");
    expect((text.match(/: keepalive/g) ?? []).length).toBeGreaterThan(1);
  });

  it("starts a call as the local device, which revocation never ends", async () => {
    expect(running.gateway.snapshot().host).toBe("app");
    running.gateway.endRevokedCall(); // no call: nothing to do, and no throw
  });
});

describe("admin routes", () => {
  it("updates the base prompt without replacing existing instructions", async () => {
    const path = join(home, "config.json");
    const raw = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify({ ...raw, instructions: { live: "Voice style", backend: "Backend style" } }),
    );
    expect(await (await admin("/config")).json()).toMatchObject({ instructions: { base: null } });

    const save = (base: string | null) =>
      admin("/config", { method: "PATCH", ...json({ instructions: { base } }) });
    const response = await save("Answer in French.");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ instructions: { base: "Answer in French." } });
    expect(running.gateway.config.instructions).toEqual({
      base: "Answer in French.",
      live: "Voice style",
      backend: "Backend style",
    });
    expect((await save(null)).status).toBe(200);
    expect(JSON.parse(readFileSync(path, "utf8")).instructions).toEqual({
      base: null,
      live: "Voice style",
      backend: "Backend style",
    });
  });

  it("reports status", async () => {
    const status = (await (await admin("/status")).json()) as Record<string, any>;
    expect(status).toMatchObject({
      home,
      listen: { ok: true, error: null },
      openai: { configured: false, source: null, hint: null },
      secrets: {
        store: "keychain",
        unreadable: [],
        cliCopy: { openaiApiKey: false, t3: false },
      },
      phone: { publicUrl: null, devices: 0 },
    });
  });

  it("checks, stores, reports and removes the OpenAI key", async () => {
    const bad = await admin("/openai-key", { method: "PUT", ...json({ key: "sk-wrong" }) });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ error: { code: "openai_key_rejected" } });

    openai.modelStatus = 404;
    const model = await admin("/openai-key", { method: "PUT", ...json({ key: "sk-test" }) });
    expect(await model.json()).toMatchObject({
      error: { code: "openai_model_unavailable", message: expect.stringContaining("gpt-live-1.1") },
    });
    openai.modelStatus = 200;

    const saved = await admin("/openai-key", { method: "PUT", ...json({ key: "sk-test" }) });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ hint: "sk-…test" });
    const vault = JSON.parse(readFileSync(join(home, "vault.json"), "utf8"));
    expect(vault.openaiApiKey).toMatch(/^sealed:/);
    expect(readFileSync(join(home, "vault.json"), "utf8")).not.toContain("sk-test");
    expect(running.gateway.snapshot().voiceConfigured).toBe(true);
    const status = (await (await admin("/status")).json()) as Record<string, any>;
    expect(status.openai).toEqual({ configured: true, source: "app", hint: "sk-…test" });

    expect((await admin("/openai-key", { method: "DELETE" })).status).toBe(204);
    expect(running.gateway.snapshot().voiceConfigured).toBe(false);
  });

  it("stores without the check when forced, and reports a refusing keychain", async () => {
    expect(
      (await admin("/openai-key", { method: "PUT", ...json({ key: "sk-x", force: true }) })).status,
    ).toBe(200);
    sealer.state.refuse = true;
    const refused = await admin("/openai-key", {
      method: "PUT",
      ...json({ key: "sk-y", force: true }),
    });
    expect(refused.status).toBe(500);
    expect(await refused.json()).toMatchObject({ error: { code: "keychain_failed" } });
  });

  it("a stored key wins over OPENAI_API_KEY in the app", async () => {
    await running.stop();
    running = await startGateway({
      home,
      env: { OPENAI_API_KEY: "sk-envkey", T3CODE_HOME: join(home, "no-t3") },
      host: "app",
      requireListen: false,
      sealer,
      persist: false,
    });
    let status = (await (await admin("/status")).json()) as Record<string, any>;
    expect(status.openai).toMatchObject({ configured: true, source: "env" });
    await admin("/openai-key", { method: "PUT", ...json({ key: "sk-test" }) });
    status = (await (await admin("/status")).json()) as Record<string, any>;
    expect(status.openai).toMatchObject({ source: "app", hint: "sk-…test" });
  });

  it("makes pairing codes for a public address, lists and revokes devices", async () => {
    const none = await admin("/pairing-codes", { method: "POST" });
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ error: { code: "no_public_url" } });

    await admin("/config", {
      method: "PATCH",
      ...json({ publicUrl: "https://mac.tail.ts.net:8443" }),
    });
    const created = await admin("/pairing-codes", { method: "POST" });
    expect(created.status).toBe(201);
    const pairing = (await created.json()) as Record<string, string>;
    expect(pairing.url).toBe(`https://mac.tail.ts.net:8443/#pair=${pairing.code}`);
    expect(pairing.qrSvg).toContain("<svg");

    const paired = await running.app.request("/v1/pair", {
      method: "POST",
      ...json({ code: pairing.code, device: "Safari on iOS" }),
    });
    expect(paired.status).toBe(200);
    const { devices } = (await (await admin("/devices")).json()) as {
      devices: Array<Record<string, unknown>>;
    };
    expect(devices).toEqual([
      {
        id: expect.any(String),
        name: "Safari on iOS",
        createdAt: expect.any(String),
        lastSeenAt: expect.any(String),
      },
    ]);
    expect(devices[0]).not.toHaveProperty("tokenSha256");
    expect((await admin(`/devices/${String(devices[0]!.id)}`, { method: "DELETE" })).status).toBe(
      204,
    );
    expect((await admin(`/devices/${String(devices[0]!.id)}`, { method: "DELETE" })).status).toBe(
      404,
    );
  });

  it("edits config.json, keeping keys it does not edit, and listens again", async () => {
    const before = (await (await admin("/config")).json()) as Record<string, any>;
    expect(before).toMatchObject({ announce: "mine", history: true, t3Home: null });
    const patched = await admin("/config", {
      method: "PATCH",
      ...json({ announce: "all", limits: { standbyCloseMinutes: 5 }, listen: "127.0.0.1:0" }),
    });
    expect(patched.status).toBe(200);
    const file = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    expect(file).toMatchObject({
      announce: "all",
      voice: "x",
      live: { baseUrl: openai.baseUrl },
      limits: { standbyCloseMinutes: 5 },
    });
    expect(running.gateway.config.announce).toBe("all");
    expect(running.gateway.config.limits).toEqual({ maxCallMinutes: 60, standbyCloseMinutes: 5 });

    const invalid = await admin("/config", { method: "PATCH", ...json({ announce: "loud" }) });
    expect(invalid.status).toBe(400);
    const notEditable = await admin("/config", { method: "PATCH", ...json({ tools: {} }) });
    expect(notEditable.status).toBe(400);
    expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).announce).toBe("all");
  });

  it("runs the doctor", async () => {
    const result = (await (await admin("/doctor", { method: "POST" })).json()) as Record<
      string,
      any
    >;
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({ id: "openai", level: "fail" });
  });
});

describe("vault", () => {
  const grant = {
    origin: "http://127.0.0.1:3773",
    accessToken: "t3-secret-token",
    expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    clientId: "c1",
    access: "auto",
  };

  it("splits secrets from devices, and writes the CLI's copy back as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "hark-vault-"));
    new CredentialStore(dir).update((c) => ({ ...c, openaiApiKey: "sk-cli", t3: grant }));
    const store = new CredentialStore(dir, fakeSealer());
    // The vault is empty: the CLI's copy is not used.
    expect(store.read()).toMatchObject({ openaiApiKey: null, t3: null });
    expect(store.cliCopy()).toEqual({ openaiApiKey: "sk-cli", t3: grant });
    store.update((c) => ({ ...c, openaiApiKey: "sk-app" }));
    createPairingCode(store);
    const file = JSON.parse(readFileSync(join(dir, "credentials.json"), "utf8"));
    expect(file.openaiApiKey).toBe("sk-cli");
    expect(file.t3).toEqual(grant);
    expect(file.pairing).toHaveLength(1);
    expect(store.read().openaiApiKey).toBe("sk-app");
    // Without the sealer, the command line sees its own copy as before.
    expect(new CredentialStore(dir).read().openaiApiKey).toBe("sk-cli");
  });

  it("adopts the CLI's copy and clears it there", () => {
    const dir = mkdtempSync(join(tmpdir(), "hark-vault-"));
    new CredentialStore(dir).update((c) => ({ ...c, openaiApiKey: "sk-cli", t3: grant }));
    const store = new CredentialStore(dir, fakeSealer());
    store.adoptCliCopy();
    expect(store.read()).toMatchObject({ openaiApiKey: "sk-cli", t3: grant });
    expect(store.cliCopy()).toEqual({ openaiApiKey: null, t3: null });
    const vault = readFileSync(join(dir, "vault.json"), "utf8");
    expect(vault).not.toContain("sk-cli");
    expect(vault).not.toContain(grant.accessToken);
    expect(JSON.parse(vault).t3).toMatchObject({ origin: grant.origin, access: "auto" });
  });

  it("never replaces a secret the vault already has, and clears the CLI copy on request", () => {
    const dir = mkdtempSync(join(tmpdir(), "hark-vault-"));
    const store = new CredentialStore(dir, fakeSealer());
    store.update((c) => ({ ...c, openaiApiKey: "sk-app" }));
    new CredentialStore(dir).update((c) => ({ ...c, openaiApiKey: "sk-cli", t3: grant }));
    store.adoptCliCopy();
    expect(store.read()).toMatchObject({ openaiApiKey: "sk-app", t3: grant });
    expect(store.cliCopy()).toEqual({ openaiApiKey: "sk-cli", t3: null });
    store.clearCliCopy();
    expect(store.cliCopy()).toEqual({ openaiApiKey: null, t3: null });
  });

  it("reports unreadable entries and keeps them until replaced", () => {
    const dir = mkdtempSync(join(tmpdir(), "hark-vault-"));
    new CredentialStore(dir, fakeSealer()).update((c) => ({
      ...c,
      openaiApiKey: "sk-app",
      t3: grant,
    }));
    const broken = new CredentialStore(dir, fakeSealer({ broken: true }));
    expect(broken.read()).toMatchObject({ openaiApiKey: null, t3: null });
    expect(broken.unreadable()).toEqual(["openaiApiKey", "t3"]);
    createPairingCode(broken);
    expect(broken.unreadable()).toEqual(["openaiApiKey", "t3"]);
    expect(new CredentialStore(dir, fakeSealer()).read().openaiApiKey).toBe("sk-app");
    broken.writeSecrets({ openaiApiKey: null });
    expect(broken.unreadable()).toEqual(["t3"]);
  });
});
