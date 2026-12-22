import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { it, expect } from "vitest";
import { launch, prepareHome, startFakeOpenAI, startFakeT3, type LaunchedApp } from "./harness.ts";

it.skipIf(process.platform !== "darwin")(
  "pairs to a remote gateway over TLS and reconnects without a local listener",
  async () => {
    const openai = await startFakeOpenAI(),
      t3 = await startFakeT3();
    const prepared = await prepareHome({ openai, t3, setupCompleted: false });
    const certs = join(prepared.dir, "certs");
    const fixtures = resolve("../mobile/test/watch");
    execFileSync(join(fixtures, "make-certs.sh"), [certs]);
    prepared.env.NODE_EXTRA_CA_CERTS = join(certs, "ca.pem");
    const stub = spawn(process.execPath, [join(fixtures, "stub-gateway.mjs"), "--tls", certs]);
    let running: LaunchedApp | undefined;
    try {
      const [line] = await once(stub.stdout, "data");
      const origin = String(line).trim().split(" ")[1];
      const path = join(prepared.home, "remote.json");
      writeFileSync(path, JSON.stringify({ origin, code: "ABCD2345" }));
      for (let i = 0; i < 2; i++) {
        running = await launch(prepared);
        const { page } = running;
        await page
          .getByText("Fix the login redirect", { exact: true })
          .first()
          .waitFor({ timeout: 12000 });
        expect(await page.getByRole("button", { name: "Start a voice call" }).isEnabled()).toBe(
          true,
        );
        expect(existsSync(join(prepared.home, "gateway.lock"))).toBe(false);
        expect(JSON.parse(readFileSync(path, "utf8")).sealed).toBeTruthy();
        await page.getByRole("button", { name: "Settings", exact: true }).click();
        await page.getByText("Show Hark in the Dock").waitFor({ timeout: 4000 });
        expect(await page.getByText("Open config file").count()).toBe(0);
        await running.close();
        running = undefined;
      }
    } finally {
      await running?.close();
      stub.kill();
      await openai.close();
      await t3.close();
    }
  },
);
