import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { startGateway } from "../src/service.ts";
import { acquireGatewayLock, GatewayBlockedError, lockPath, readLock } from "../src/state.ts";
import { fakeSealer } from "./fakes.ts";

const tempHome = () => mkdtempSync(join(tmpdir(), "hark-lock-"));
const base = { host: "cli" as const, version: "0.0.0", listen: "127.0.0.1:0", instance: "i" };

/** A pid that is certainly not running: a child that has already exited. */
function deadPid(): number {
  return spawnSync(process.execPath, ["-e", ""]).pid;
}

function writeLock(home: string, pid: number, ageMs = 0, host: "app" | "cli" = "app") {
  writeFileSync(
    lockPath(home),
    JSON.stringify({ ...base, pid, host, version: "0.2.0", startedAt: new Date().toISOString() }),
  );
  if (ageMs) {
    const then = new Date(Date.now() - ageMs);
    utimesSync(lockPath(home), then, then);
  }
}

describe("gateway.lock", () => {
  it("is taken, held, and released", async () => {
    const home = tempHome();
    const lock = await acquireGatewayLock(home, base);
    expect(readLock(home)).toMatchObject({ pid: process.pid, host: "cli" });
    lock.release();
    expect(existsSync(lockPath(home))).toBe(false);
  });

  it("appears whole, and leaves nothing else behind", async () => {
    const home = tempHome();
    const lock = await acquireGatewayLock(home, base);
    expect(readdirSync(home)).toEqual(["gateway.lock"]);
    lock.release();
    expect(readdirSync(home)).toEqual([]);
  });

  it("takes over a lock that cannot be read", async () => {
    const home = tempHome();
    writeFileSync(lockPath(home), "");
    const lock = await acquireGatewayLock(home, base);
    expect(readLock(home)).toMatchObject({ pid: process.pid });
    lock.release();
  });

  it("blocks while another live process holds a fresh lock", async () => {
    const home = tempHome();
    // The parent of this test process is alive and is not us.
    writeLock(home, process.ppid);
    const error = await acquireGatewayLock(home, base).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GatewayBlockedError);
    expect((error as GatewayBlockedError).blocked).toEqual({
      reason: "other_gateway",
      other: { pid: process.ppid, host: "app", version: "0.2.0" },
    });
  });

  it("takes over a lock whose pid is gone", async () => {
    const home = tempHome();
    writeLock(home, deadPid());
    const lock = await acquireGatewayLock(home, base);
    expect(JSON.parse(readFileSync(lockPath(home), "utf8")).pid).toBe(process.pid);
    lock.release();
  });

  it("takes over a live pid's lock that stays old, after a second look", async () => {
    const home = tempHome();
    writeLock(home, process.ppid, 60_000);
    const started = Date.now();
    const lock = await acquireGatewayLock(home, base, { staleWaitMs: 50 });
    // It waited for the second look (timers may fire a millisecond early).
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    lock.release();
  });

  it("treats a lock with the caller's own pid as its own", async () => {
    const home = tempHome();
    writeLock(home, process.pid);
    const lock = await acquireGatewayLock(home, base);
    lock.release();
  });
});

describe("startGateway and the lock", () => {
  it("blocks a second gateway on the same home, not on another", async () => {
    const home = tempHome();
    writeFileSync(join(home, "config.json"), JSON.stringify({ listen: "127.0.0.1:0" }));
    // A holder in another process: simulated by a fresh lock with a live foreign pid.
    writeLock(home, process.ppid, 0, "app");
    await expect(
      startGateway({ home, env: {}, host: "cli", requireListen: true, persist: false }),
    ).rejects.toMatchObject({ blocked: { reason: "other_gateway", other: { host: "app" } } });

    const other = tempHome();
    writeFileSync(join(other, "config.json"), JSON.stringify({ listen: "127.0.0.1:0" }));
    const running = await startGateway({
      home: other,
      env: {},
      host: "app",
      requireListen: false,
      persist: false,
      sealer: fakeSealer(),
    });
    expect(readLock(other)).toMatchObject({ host: "app", instance: running.gateway.instance });
    await running.stop();
    expect(existsSync(lockPath(other))).toBe(false);
  });

  it("blocks on a 0.1.0 gateway answering on the port, and releases the lock", async () => {
    const server = createServer((_request, response) =>
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, version: "0.1.0" })),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const home = tempHome();
    writeFileSync(join(home, "config.json"), JSON.stringify({ listen: `127.0.0.1:${port}` }));
    try {
      await expect(
        startGateway({ home, env: {}, host: "app", requireListen: false, persist: false }),
      ).rejects.toMatchObject({
        blocked: { reason: "other_gateway", other: { pid: null, version: "0.1.0" } },
      });
      expect(existsSync(lockPath(home))).toBe(false);
    } finally {
      server.close();
    }
  });

  it("reports a file it cannot read", async () => {
    const home = tempHome();
    writeFileSync(join(home, "config.json"), JSON.stringify({ announce: "loud" }));
    await expect(
      startGateway({ home, env: {}, host: "app", requireListen: false }),
    ).rejects.toMatchObject({
      blocked: { reason: "invalid_file", file: join(home, "config.json") },
    });
    writeFileSync(join(home, "config.json"), "{}");
    writeFileSync(join(home, "vault.json"), "{not json");
    await expect(
      startGateway({ home, env: {}, host: "app", requireListen: false, sealer: fakeSealer() }),
    ).rejects.toMatchObject({
      blocked: { reason: "invalid_file", file: join(home, "vault.json") },
    });
  });
});

describe("hark under a held lock", () => {
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const runCli = (home: string, args: string[]) =>
    new Promise<{ code: number | null; output: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", cli, ...args],
        {
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            HARK_HOME: home,
            T3CODE_HOME: join(home, "no-t3"),
            HARK_LOG: "silent",
          },
        },
      );
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.on("data", (chunk) => (output += chunk));
      child.on("close", (code) => resolve({ code, output }));
    });

  it("hark serve refuses while the app holds the gateway", async () => {
    const home = tempHome();
    writeFileSync(join(home, "config.json"), JSON.stringify({ listen: "127.0.0.1:0" }));
    writeLock(home, process.pid, 0, "app");
    const result = await runCli(home, ["serve"]);
    expect(result.code).toBe(1);
    expect(result.output).toContain(
      `The Hark app is already running the gateway for ${home} (pid ${process.pid}). Quit Hark first.`,
    );
  });

  it("hark login refuses when the app keeps the sign-in, and doctor says the app keeps it", async () => {
    const home = tempHome();
    new (await import("../src/state.ts")).CredentialStore(home, fakeSealer()).update((c) => ({
      ...c,
      openaiApiKey: "sk-app",
      t3: {
        origin: "http://127.0.0.1:9",
        accessToken: "tok",
        expiresAt: new Date(Date.now() + 86_400_000 * 20).toISOString(),
        clientId: "c",
        access: "auto",
      },
    }));
    const login = await runCli(home, ["login", "--origin", "http://127.0.0.1:9"]);
    expect(login.code).toBe(1);
    expect(login.output).toContain("The Hark app keeps the T3 Code sign-in");
    expect(login.output).toContain("hark login --force");

    const doctor = await runCli(home, ["doctor"]);
    expect(doctor.output).toContain(
      "! OpenAI API key: kept by the Hark app (not readable from the command line)",
    );
    expect(doctor.output).toContain(
      "! T3 Code sign-in: kept by the Hark app (not readable from the command line)",
    );
    expect(doctor.output).toContain("! The Hark app is not running, so neither is its gateway");
  });
});
