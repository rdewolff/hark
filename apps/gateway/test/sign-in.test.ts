import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type RunningGateway, startGateway } from "../src/service.ts";
import { CredentialStore } from "../src/state.ts";
import { fakeSealer, type FakeT3, fakeT3Cli, fakeT3Home, startFakeT3, waitFor } from "./fakes.ts";

const TRUSTED = { trusted: true as const };
let t3: FakeT3;
let dir: string;
let home: string;
let running: RunningGateway | undefined;

beforeEach(async () => {
  t3 = await startFakeT3();
  dir = mkdtempSync(join(tmpdir(), "hark-signin-"));
  home = join(dir, "hark");
});

afterEach(async () => {
  await running?.stop();
  running = undefined;
  await t3.close();
});

/** A gateway whose T3 home is a fake one; `t3` is a fake runner, never a real command. */
async function start(
  options: {
    origin?: string | null;
    serverVersion?: string;
    cli?: boolean;
    cliFail?: string;
    installed?: boolean;
  } = {},
) {
  const t3Home =
    options.installed === false
      ? join(dir, "missing")
      : fakeT3Home(dir, {
          ...(options.origin === null ? {} : { origin: options.origin ?? t3.origin }),
          ...(options.serverVersion ? { serverVersion: options.serverVersion } : {}),
        });
  const cliPath = join(dir, "t3-stub");
  writeFileSync(cliPath, "never run");
  const cli = fakeT3Cli(t3, options.cliFail ? { fail: options.cliFail } : {});
  running = await startGateway({
    home,
    env: {
      T3CODE_HOME: t3Home,
      ...(options.cli === false ? {} : { T3CODE_CLI_PATH: cliPath }),
      PATH: "",
    },
    host: "app",
    requireListen: false,
    override: { listen: "127.0.0.1:0" },
    sealer: fakeSealer(),
    persist: false,
    run: cli.run,
  });
  return cli;
}

async function signIn(body: Record<string, unknown>) {
  const response = await running!.app.request(
    "/v1/admin/t3/sign-in",
    { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } },
    TRUSTED,
  );
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

describe("signing in without a code", () => {
  it("asks t3 for a code, signs in at the chosen level and stores the grant sealed", async () => {
    const cli = await start();
    const result = await signIn({ access: "auto" });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ access: "auto", expiresAt: expect.any(String) });
    expect(t3.signIn.approvals).toEqual([{ code: "T3CODE000001", access: "auto" }]);
    expect(cli.calls[0]?.args).toEqual([
      "auth",
      "pairing",
      "create",
      "--ttl",
      "5m",
      "--label",
      "Hark",
      "--json",
    ]);
    const grant = running!.gateway.credentials.read().t3;
    expect(grant).toMatchObject({ origin: t3.origin, accessToken: "t3-issued-1", access: "auto" });
    expect(readFileSync(join(home, "vault.json"), "utf8")).not.toContain("t3-issued-1");
    const status = (await (
      await running!.app.request("/v1/admin/status", {}, TRUSTED)
    ).json()) as Record<string, any>;
    expect(status.t3).toMatchObject({
      targets: [
        {
          id: "native",
          running: true,
          serverVersion: "0.1.13",
          supported: true,
          selfSignIn: true,
        },
      ],
      selected: "native",
      installed: true,
      signedIn: true,
      access: "auto",
      renews: true,
    });
    // The new sign-in works for T3 Code's tools.
    expect(await running!.gateway.t3().listTools()).toHaveLength(t3.tools.length);
  });

  it("revokes the grant it replaces, and signs out", async () => {
    await start();
    await signIn({ access: "auto" });
    await signIn({ access: "full-access" });
    expect(t3.signIn.revoked).toEqual(["t3-issued-1"]);
    expect(running!.gateway.credentials.read().t3?.access).toBe("full-access");
    const out = await running!.app.request("/v1/admin/t3/sign-out", { method: "POST" }, TRUSTED);
    expect(out.status).toBe(204);
    expect(t3.signIn.revoked).toEqual(["t3-issued-1", "t3-issued-2"]);
    expect(running!.gateway.credentials.read().t3).toBeNull();
  });
});

describe("the states of §8.5", () => {
  it("t3_not_installed", async () => {
    await start({ installed: false });
    expect((await signIn({ access: "auto" })).body.error.code).toBe("t3_not_installed");
  });

  it("t3_not_running", async () => {
    await start({ origin: null });
    expect((await signIn({ access: "auto" })).body.error.code).toBe("t3_not_running");
  });

  it("t3_too_old", async () => {
    await start({ serverVersion: "0.1.9" });
    const { body } = await signIn({ access: "auto" });
    expect(body.error).toEqual({
      code: "t3_too_old",
      message:
        "T3 Code 0.1.9 is too old. Hark needs 0.1.13 or newer. Update T3 Code, then come back.",
    });
  });

  it("t3_cli_missing, then a pasted code works", async () => {
    await start({ cli: false });
    expect((await signIn({ access: "auto" })).body.error.code).toBe("t3_cli_missing");
    t3.signIn.codes.add("PASTEDCODE12");
    const pasted = await signIn({ access: "auto", code: "PASTEDCODE12" });
    expect(pasted.status).toBe(200);
    expect(t3.signIn.approvals).toEqual([{ code: "PASTEDCODE12", access: "auto" }]);
  });

  it("t3_cli_failed, with the command's last error line", async () => {
    await start({ cliFail: "No T3 Code data here" });
    expect((await signIn({ access: "auto" })).body.error).toEqual({
      code: "t3_cli_failed",
      message: "No T3 Code data here",
    });
  });

  it("t3_wrong_code_kind for a Hark pairing code", async () => {
    await start();
    for (const code of ["ABCD-1234", "abcd1234", "0O1I-LL23"])
      expect((await signIn({ access: "auto", code })).body.error.code).toBe("t3_wrong_code_kind");
  });

  it("t3_refused with T3 Code's message, and the issued code is withdrawn", async () => {
    const cli = await start();
    const wrong = await signIn({ access: "auto", code: "WRONGCODE123" });
    expect(wrong.body.error).toEqual({
      code: "t3_refused",
      message: "The pairing code is invalid or has expired.",
    });
    // A code from t3 that T3 Code then refuses is revoked through t3.
    t3.signIn.codes.clear();
    const realSignIn = t3.signIn.codes.add.bind(t3.signIn.codes);
    t3.signIn.codes.add = () => t3.signIn.codes; // the code t3 prints is unknown to T3 Code
    const refused = await signIn({ access: "auto" });
    t3.signIn.codes.add = realSignIn;
    expect(refused.body.error.code).toBe("t3_refused");
    expect(cli.calls.at(-1)?.args).toEqual(["auth", "pairing", "revoke", "cred-1"]);
  });
});

describe("renewal", () => {
  function storeGrant(daysLeft: number, access: string | null = "auto") {
    new CredentialStore(home, fakeSealer()).update((c) => ({
      ...c,
      t3: {
        origin: t3.origin,
        accessToken: "old-token",
        expiresAt: new Date(Date.now() + daysLeft * 86_400_000).toISOString(),
        clientId: "c0",
        access,
      },
    }));
  }

  it("renews at 6 days left, at the same level, and revokes the old token", async () => {
    storeGrant(6, "full-access");
    await start();
    await waitFor(() => t3.signIn.revoked.includes("old-token"));
    expect(t3.signIn.approvals).toEqual([{ code: "T3CODE000001", access: "full-access" }]);
    expect(running!.gateway.credentials.read().t3).toMatchObject({
      accessToken: "t3-issued-1",
      access: "full-access",
    });
  });

  it("does nothing with more than 7 days left", async () => {
    storeGrant(20);
    await start();
    await running!.gateway.renew();
    expect(t3.signIn.approvals).toEqual([]);
  });

  it("warns when renewal fails, worded for the app's phones", async () => {
    storeGrant(3);
    await start({ cliFail: "boom" });
    const notices: Array<{ text: string; code?: string }> = [];
    running!.gateway.hub.subscribe((event) => event.type === "notice" && notices.push(event));
    await running!.gateway.renew();
    expect(notices).toEqual([
      expect.objectContaining({
        code: "t3_renewal_failed",
        text: "Hark could not renew its connection to T3 Code. Open Hark on the computer.",
      }),
    ]);
  });

  it("does not renew a sign-in made at another computer's address", async () => {
    storeGrant(3);
    new CredentialStore(home, fakeSealer()).update((c) => ({
      ...c,
      t3: { ...c.t3!, origin: "http://100.64.0.7:3773" },
    }));
    await start();
    expect(running!.gateway.renews()).toBe(false);
    await running!.gateway.renew();
    // The local T3 Code runs and has a `t3` command, and is left alone.
    expect(t3.signIn.approvals).toEqual([]);
    expect(running!.gateway.credentials.read().t3?.accessToken).toBe("old-token");
    expect(running!.gateway.t3Origin()).toBe("http://100.64.0.7:3773");
  });

  it("warns as before when renewal is off", async () => {
    storeGrant(3);
    writeFileSync(join(home, "config.json"), JSON.stringify({ t3AutoRenew: false }));
    await start();
    const notices: Array<{ code?: string }> = [];
    running!.gateway.hub.subscribe((event) => event.type === "notice" && notices.push(event));
    await running!.gateway.renew();
    expect(notices).toEqual([expect.objectContaining({ code: "t3_expiring" })]);
    expect(t3.signIn.approvals).toEqual([]);
  });
});

describe("the live origin", () => {
  it("follows the running server over the origin stored at sign-in", async () => {
    new CredentialStore(home, fakeSealer()).update((c) => ({
      ...c,
      t3: {
        origin: "http://127.0.0.1:9",
        accessToken: "t3-token",
        expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
        clientId: "c0",
        access: "auto",
      },
    }));
    await start();
    await running!.gateway.targets();
    expect(running!.gateway.t3Origin()).toBe(t3.origin);
    expect(running!.gateway.snapshot().environment.origin).toBe(t3.origin);
  });
});
