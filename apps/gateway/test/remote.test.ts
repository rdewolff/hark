import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  disableServe,
  enableServe,
  findTailscale,
  proxyTarget,
  type RemoteDeps,
  remoteStatus,
} from "../src/remote.ts";
import { startGateway } from "../src/service.ts";
import { fakeRun, fakeSealer } from "./fakes.ts";

/** `tailscale status --json`, as recorded (trimmed to what Hark reads). */
const status = (state = "Running", capMap: Record<string, unknown> | undefined = { https: null }) =>
  JSON.stringify({
    Version: "1.90.0",
    BackendState: state,
    Self: { DNSName: "mac.tail1234.ts.net.", ...(capMap ? { CapMap: capMap } : {}) },
  });

/** `tailscale serve status --json`: TCP by port, Web by "<name>:<port>". */
const serve = (entries: Record<number, string> = {}) =>
  JSON.stringify({
    TCP: Object.fromEntries(Object.keys(entries).map((port) => [port, { HTTPS: true }])),
    Web: Object.fromEntries(
      Object.entries(entries).map(([port, proxy]) => [
        `mac.tail1234.ts.net:${port}`,
        { Handlers: { "/": { Proxy: proxy } } },
      ]),
    ),
  });

function deps(
  answers: {
    status?: string;
    statusCode?: number;
    serve?: string;
    serveCode?: number;
    stderr?: string;
  },
  extra: Partial<RemoteDeps> = {},
) {
  let served = answers.serve ?? serve();
  const fake = fakeRun((call) => {
    if (call.args[0] === "status")
      return {
        code: answers.statusCode ?? 0,
        stdout: answers.status ?? status(),
        // A stale second CLI warns on stderr; Hark reads stdout only.
        stderr: "Warning: client version 1.80 != tailscaled server version 1.90",
      };
    if (call.args.join(" ") === "serve status --json") return { stdout: served };
    if (call.args[0] === "serve") {
      if (answers.serveCode) return { code: answers.serveCode, stderr: answers.stderr ?? "" };
      const port = /--https=(\d+)/.exec(call.args.join(" "))?.[1];
      if (call.args.includes("off")) served = serve();
      else if (port) served = serve({ 443: "http://127.0.0.1:3773", [port]: call.args.at(-1)! });
      return { stdout: "" };
    }
    return { code: 1 };
  });
  return {
    fake,
    deps: {
      publicUrl: null,
      listen: "127.0.0.1:3774",
      env: { HARK_TAILSCALE: "/usr/local/bin/tailscale" },
      platform: "darwin" as const,
      run: fake.run,
      instance: "me",
      ...extra,
    },
  };
}

describe("finding the Tailscale CLI", () => {
  const only =
    (...files: string[]) =>
    (path: string) =>
      files.includes(path);
  it("prefers the app's own CLI on macOS, then Homebrew, then PATH", () => {
    expect(
      findTailscale(
        { PATH: "/x" },
        "darwin",
        only("/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/opt/homebrew/bin/tailscale"),
      ),
    ).toBe("/Applications/Tailscale.app/Contents/MacOS/Tailscale");
    expect(findTailscale({ PATH: "/x" }, "darwin", only("/x/tailscale"))).toBe("/x/tailscale");
    expect(findTailscale({ PATH: "" }, "darwin", () => false)).toBeNull();
  });
  it("uses Program Files on Windows", () => {
    expect(
      findTailscale(
        { ProgramFiles: "C:\\Program Files" },
        "win32",
        only("C:\\Program Files\\Tailscale\\tailscale.exe"),
      ),
    ).toBe("C:\\Program Files\\Tailscale\\tailscale.exe");
  });
  it("maps localhost to 127.0.0.1 for the proxy target", () => {
    expect(proxyTarget("localhost:3774")).toBe("http://127.0.0.1:3774");
    expect(proxyTarget("0.0.0.0:3774")).toBe("http://127.0.0.1:3774");
  });
});

describe("remote status, per state of §10", () => {
  it("missing: no CLI", async () => {
    const { deps: d } = deps({}, { env: { HARK_TAILSCALE: "none" } });
    expect((await remoteStatus(d)).tailscale).toEqual({
      state: "missing",
      url: null,
      command: null,
    });
  });

  it("stopped: logged out, or the CLI fails", async () => {
    expect((await remoteStatus(deps({ status: status("NeedsLogin") }).deps)).tailscale.state).toBe(
      "stopped",
    );
    expect((await remoteStatus(deps({ statusCode: 1, status: "" }).deps)).tailscale.state).toBe(
      "stopped",
    );
  });

  it("no_https: CapMap without https", async () => {
    const { deps: d } = deps({ status: status("Running", { "funnel-ports?ports=443": null }) });
    expect((await remoteStatus(d)).tailscale.state).toBe("no_https");
  });

  it("ready: the first free port from 8443, never 443, and the command to show", async () => {
    const { deps: d } = deps({
      serve: serve({ 443: "http://127.0.0.1:3773", 8443: "http://127.0.0.1:9999" }),
    });
    expect((await remoteStatus(d)).tailscale).toEqual({
      state: "ready",
      url: "https://mac.tail1234.ts.net:8444",
      command: "tailscale serve --bg --https=8444 http://127.0.0.1:3774",
    });
  });

  it("ready: an older CLI with no CapMap at all", async () => {
    const { deps: d } = deps({ status: status("Running", undefined) });
    expect((await remoteStatus(d)).tailscale.state).toBe("ready");
  });

  it("serving: a Web entry proxies to this gateway (localhost counts)", async () => {
    const { deps: d } = deps({ serve: serve({ 8445: "http://localhost:3774" }) });
    expect((await remoteStatus(d)).tailscale).toEqual({
      state: "serving",
      url: "https://mac.tail1234.ts.net:8445",
      command: null,
    });
  });

  it("checks that the public address reaches this gateway", async () => {
    const server = createServer((_q, r) =>
      r
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ ok: true, instance: "me" })),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect((await remoteStatus(deps({}, { publicUrl: url }).deps)).reachable).toBe(true);
      expect(
        (await remoteStatus(deps({}, { publicUrl: url, instance: "other" }).deps)).reachable,
      ).toBe(false);
      expect((await remoteStatus(deps({}).deps)).reachable).toBeNull();
    } finally {
      server.close();
    }
  });
});

describe("turning Serve on and off", () => {
  it("runs serve --bg on the free port, then verifies it", async () => {
    const { deps: d, fake } = deps({ serve: serve({ 443: "http://127.0.0.1:3773" }) });
    expect(await enableServe(d)).toBe("https://mac.tail1234.ts.net:8443");
    expect(fake.calls.find((call) => call.args.includes("--bg"))?.args).toEqual([
      "serve",
      "--bg",
      "--https=8443",
      "http://127.0.0.1:3774",
    ]);
    expect(await disableServe(d)).toBe("https://mac.tail1234.ts.net:8443");
    expect(fake.calls.at(-1)?.args).toEqual(["serve", "--https=8443", "off"]);
  });

  it("maps refusals, and quotes nothing from stderr", async () => {
    await expect(
      enableServe(deps({ serveCode: 1, stderr: "Access denied: serve config denied" }).deps),
    ).rejects.toMatchObject({ code: "tailscale_permission_denied" });
    await expect(
      enableServe(deps({ serveCode: 1, stderr: "not logged in" }).deps),
    ).rejects.toMatchObject({ code: "tailscale_not_logged_in" });
    const failed = await enableServe(
      deps({ serveCode: 1, stderr: "node mac-secret-name key nodekey:abc failed" }).deps,
    ).catch((error: Error) => error);
    expect(failed).toMatchObject({ code: "tailscale_failed" });
    expect((failed as Error).message).not.toContain("nodekey");
  });
});

describe("remote admin routes", () => {
  it("turn phone access on, save the address, and turn it off", async () => {
    const home = mkdtempSync(join(tmpdir(), "hark-remote-"));
    writeFileSync(join(home, "config.json"), JSON.stringify({ listen: "127.0.0.1:0" }));
    const { fake } = deps({});
    const running = await startGateway({
      home,
      env: { HARK_TAILSCALE: "/fake/tailscale", T3CODE_HOME: join(home, "no-t3") },
      host: "app",
      requireListen: false,
      sealer: fakeSealer(),
      persist: false,
      run: fake.run,
    });
    const trusted = { trusted: true as const };
    try {
      const before = (await (
        await running.app.request("/v1/admin/remote", {}, trusted)
      ).json()) as any;
      expect(before.tailscale.state).toBe("ready");
      const on = (await (
        await running.app.request("/v1/admin/remote/tailscale", { method: "POST" }, trusted)
      ).json()) as any;
      expect(on.tailscale.state).toBe("serving");
      expect(on.publicUrl).toBe("https://mac.tail1234.ts.net:8443");
      expect(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).publicUrl).toBe(
        "https://mac.tail1234.ts.net:8443",
      );
      const off = (await (
        await running.app.request("/v1/admin/remote/tailscale", { method: "DELETE" }, trusted)
      ).json()) as any;
      expect(off.publicUrl).toBeNull();
    } finally {
      await running.stop();
    }
  });
});
