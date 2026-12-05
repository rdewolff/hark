/**
 * Signs in to a real T3 Code through the admin route, with its real `t3` command, then signs out,
 * which revokes the credential at T3 Code. Opt-in, because it creates a T3 Code credential:
 *
 *   HARK_E2E_REAL_SIGNIN=1 HARK_E2E_T3_HOME="$HOME/.t3" pnpm vitest run test/real-t3-signin.test.ts
 *
 * Hark's own files go to a temporary folder; the T3 home is only read, and `t3` is run once to
 * create a sign-in code. No port is bound and no keychain is touched (fake sealer).
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { startGateway } from "../src/service.ts";
import { fakeSealer } from "./fakes.ts";

const t3Home = process.env.HARK_E2E_T3_HOME;

describe.runIf(process.env.HARK_E2E_REAL_SIGNIN === "1" && t3Home)("real T3 Code sign-in", () => {
  it("connects with no code through POST /v1/admin/t3/sign-in, then signs out", async () => {
    const home = mkdtempSync(join(tmpdir(), "hark-real-signin-"));
    const running = await startGateway({
      home,
      env: { PATH: process.env.PATH, T3CODE_HOME: t3Home },
      host: "app",
      requireListen: false,
      override: { listen: "127.0.0.1:0" },
      sealer: fakeSealer(),
      persist: false,
    });
    try {
      const trusted = { trusted: true as const };
      const status = (await (
        await running.app.request("/v1/admin/status", {}, trusted)
      ).json()) as Record<string, any>;
      expect(status.t3.targets[0]).toMatchObject({ id: "native", running: true, selfSignIn: true });
      const signedIn = await running.app.request(
        "/v1/admin/t3/sign-in",
        {
          method: "POST",
          body: JSON.stringify({ access: "read-only" }),
          headers: { "content-type": "application/json" },
        },
        trusted,
      );
      expect(signedIn.status).toBe(200);
      expect((await running.gateway.t3().listTools()).length).toBeGreaterThan(0);
    } finally {
      await running.app.request("/v1/admin/t3/sign-out", { method: "POST" }, { trusted: true });
      await running.stop();
    }
  }, 60_000);
});
