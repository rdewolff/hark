import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createLocalSignInCode } from "../src/local-t3.ts";
import {
  defaultRun,
  findT3Cli,
  isLoopbackOrigin,
  locateNative,
  resolveT3Origin,
  selectTarget,
  t3HomeFor,
  t3Invocation,
  type T3Target,
  versionSupported,
} from "../src/t3-locate.ts";
import { type FakeT3, fakeRun, fakeT3Home, startFakeT3 } from "./fakes.ts";

const only =
  (...files: string[]) =>
  (path: string) =>
    files.includes(path);

describe("findT3Cli on macOS and Linux", () => {
  const env = { HOME: "/Users/u", PATH: "/usr/bin:/custom/bin" };
  const home = "/Users/u/.t3";
  const find = (exists: (path: string) => boolean, extra: NodeJS.ProcessEnv = {}) =>
    findT3Cli({ env: { ...env, ...extra }, platform: "darwin", home, exists });

  it("1: T3CODE_CLI_PATH first", () => {
    expect(find(only("/opt/t3", "/Users/u/.t3/bin/t3"), { T3CODE_CLI_PATH: "/opt/t3" })).toEqual({
      via: "exec",
      file: "/opt/t3",
    });
  });
  it("2: the desktop app's launcher in the T3 home", () => {
    expect(find(only("/Users/u/.t3/bin/t3", "/Users/u/.local/bin/t3"))).toEqual({
      via: "exec",
      file: "/Users/u/.t3/bin/t3",
    });
  });
  it("3: ~/.local/bin, then ~/bin", () => {
    expect(find(only("/Users/u/.local/bin/t3", "/Users/u/bin/t3"))?.file).toBe(
      "/Users/u/.local/bin/t3",
    );
    expect(find(only("/Users/u/bin/t3", "/custom/bin/t3"))?.file).toBe("/Users/u/bin/t3");
  });
  it("4: PATH, then Homebrew and /usr/local", () => {
    expect(find(only("/custom/bin/t3", "/opt/homebrew/bin/t3"))?.file).toBe("/custom/bin/t3");
    expect(find(only("/opt/homebrew/bin/t3", "/usr/local/bin/t3"))?.file).toBe(
      "/opt/homebrew/bin/t3",
    );
    expect(find(only("/usr/local/bin/t3"))?.file).toBe("/usr/local/bin/t3");
  });
  it("none", () => {
    expect(find(() => false)).toBeNull();
  });
});

describe("findT3Cli on Windows", () => {
  const env = { USERPROFILE: "C:\\Users\\u", Path: "C:\\Tools;C:\\Other" };
  const home = "C:\\Users\\u\\.t3";
  const find = (exists: (path: string) => boolean, extra: NodeJS.ProcessEnv = {}) =>
    findT3Cli({ env: { ...env, ...extra }, platform: "win32", home, exists });

  it("1: T3CODE_CLI_PATH, a .cmd runs through cmd.exe", () => {
    expect(find(only("D:\\t3.cmd"), { T3CODE_CLI_PATH: "D:\\t3.cmd" })).toEqual({
      via: "cmd",
      file: "D:\\t3.cmd",
    });
  });
  it("2: <home>\\bin\\t3.cmd", () => {
    expect(find(only("C:\\Users\\u\\.t3\\bin\\t3.cmd"))).toEqual({
      via: "cmd",
      file: "C:\\Users\\u\\.t3\\bin\\t3.cmd",
    });
  });
  it("3: %USERPROFILE%\\.local\\bin\\t3.cmd", () => {
    expect(find(only("C:\\Users\\u\\.local\\bin\\t3.cmd"))?.file).toBe(
      "C:\\Users\\u\\.local\\bin\\t3.cmd",
    );
  });
  it("4: t3.cmd, then t3.exe, in each PATH entry", () => {
    expect(find(only("C:\\Tools\\t3.exe", "C:\\Other\\t3.cmd"))).toEqual({
      via: "exec",
      file: "C:\\Tools\\t3.exe",
    });
    expect(find(only("C:\\Other\\t3.cmd"))).toEqual({ via: "cmd", file: "C:\\Other\\t3.cmd" });
  });
  it("refuses a .cmd path with shell characters", () => {
    for (const bad of ['C:\\a"b\\t3.cmd', "C:\\100%\\t3.cmd", "C:\\a&b\\t3.cmd", "C:\\a!b\\t3.cmd"])
      expect(find(only(bad), { T3CODE_CLI_PATH: bad })).toBeNull();
  });
  it("the T3 home follows USERPROFILE", () => {
    expect(t3HomeFor(env, { t3Home: null }, "win32")).toBe(win32.join("C:\\Users\\u", ".t3"));
    expect(t3HomeFor({ ...env, T3CODE_HOME: "E:\\t3" }, { t3Home: null }, "win32")).toBe("E:\\t3");
    expect(t3HomeFor(env, { t3Home: "F:\\x" }, "win32")).toBe("F:\\x");
  });
});

describe("running t3", () => {
  it("runs a .cmd through cmd.exe with one verbatim command line", () => {
    const invocation = t3Invocation(
      { via: "cmd", file: "C:\\Program Files\\T3\\t3.cmd" },
      ["auth", "pairing", "create", "--ttl", "5m", "--label", "Hark", "--json"],
      { ComSpec: "C:\\Windows\\system32\\cmd.exe" },
      "C:\\Users\\u\\.t3",
    );
    expect(invocation).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        '""C:\\Program Files\\T3\\t3.cmd" auth pairing create --ttl 5m --label Hark --json"',
      ],
      options: {
        env: { ComSpec: "C:\\Windows\\system32\\cmd.exe", T3CODE_HOME: "C:\\Users\\u\\.t3" },
        verbatim: true,
      },
    });
  });

  it("refuses arguments that are not plain words", () => {
    expect(() => t3Invocation({ via: "exec", file: "/t3" }, ["a b"], {}, "/h")).toThrow();
    expect(() => t3Invocation({ via: "cmd", file: "C:\\t3.cmd" }, ["x&y"], {}, "C:\\h")).toThrow();
  });

  it("issues a code with the label Hark and revokes it, through any runner", async () => {
    const { run, calls } = fakeRun((call) =>
      call.args.includes("create")
        ? { stdout: 'banner\n{"id":"cred-1","credential":"SECRET123456","scopes":[]}\n' }
        : { stdout: "" },
    );
    const issued = await createLocalSignInCode({ via: "exec", file: "/t3" }, run, {
      env: { PATH: "/bin" },
      home: "/h/.t3",
    });
    expect(issued.code).toBe("SECRET123456");
    expect(calls[0]).toMatchObject({
      file: "/t3",
      args: ["auth", "pairing", "create", "--ttl", "5m", "--label", "Hark", "--json"],
      env: { PATH: "/bin", T3CODE_HOME: "/h/.t3" },
    });
    await issued.revoke();
    expect(calls[1]?.args).toEqual(["auth", "pairing", "revoke", "cred-1"]);
  });

  it("reports the command's last error line, and output without a code", async () => {
    const failing = fakeRun(() => ({ code: 1, stderr: "starting\nNo T3 Code data here\n" }));
    await expect(
      createLocalSignInCode({ via: "exec", file: "/t3" }, failing.run, { env: {}, home: "/h" }),
    ).rejects.toThrow("No T3 Code data here");
    const noJson = fakeRun(() => ({ stdout: "not json" }));
    await expect(
      createLocalSignInCode({ via: "exec", file: "/t3" }, noJson.run, { env: {}, home: "/h" }),
    ).rejects.toThrow("did not print JSON");
    const noCode = fakeRun(() => ({ stdout: '{"id":"x"}' }));
    await expect(
      createLocalSignInCode({ via: "exec", file: "/t3" }, noCode.run, { env: {}, home: "/h" }),
    ).rejects.toThrow("printed no code");
  });

  it.runIf(process.platform !== "win32")("runs a real script with the default runner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hark t3 "));
    const script = join(dir, "t3");
    writeFileSync(
      script,
      `#!/bin/sh\necho "$T3CODE_HOME $@" > "${dir}/args"\necho '{"id":"c1","credential":"ABCDEFGHJKMN"}'\n`,
    );
    chmodSync(script, 0o755);
    const issued = await createLocalSignInCode({ via: "exec", file: script }, defaultRun, {
      env: { PATH: process.env.PATH },
      home: "/x/.t3",
    });
    expect(issued.code).toBe("ABCDEFGHJKMN");
    expect(readFileSync(join(dir, "args"), "utf8").trim()).toBe(
      "/x/.t3 auth pairing create --ttl 5m --label Hark --json",
    );
  });

  // §15: a t3.cmd stub in a folder with a space, through the real cmd.exe (Windows CI only).
  it.runIf(process.platform === "win32")(
    "runs a t3.cmd stub through the real cmd.exe",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hark t3 "));
      const stub = join(dir, "t3.cmd");
      writeFileSync(
        stub,
        [
          "@echo off",
          `echo %T3CODE_HOME% %*> "${join(dir, "args.txt")}"`,
          'echo {"id":"cred-1","credential":"WINCODE12345","scopes":[]}',
          "",
        ].join("\r\n"),
      );
      const cli = findT3Cli({ env: { T3CODE_CLI_PATH: stub }, platform: "win32", home: dir });
      expect(cli).toEqual({ via: "cmd", file: stub });
      const issued = await createLocalSignInCode(cli!, defaultRun, {
        env: process.env,
        home: "C:\\t3home",
      });
      expect(issued.code).toBe("WINCODE12345");
      expect(readFileSync(join(dir, "args.txt"), "utf8").trim()).toBe(
        "C:\\t3home auth pairing create --ttl 5m --label Hark --json",
      );
      await issued.revoke();
    },
  );
});

describe("locating the native T3 Code", () => {
  let t3: FakeT3;
  beforeEach(async () => {
    t3 = await startFakeT3();
  });
  afterEach(async () => {
    await t3.close();
  });
  const { run } = fakeRun(() => ({ code: 127 }));

  it("is running when the record parses, the pid is alive and the server says it is T3 Code", async () => {
    const home = fakeT3Home(mkdtempSync(join(tmpdir(), "hark-loc-")), { origin: t3.origin });
    const target = await locateNative({
      env: { T3CODE_HOME: home, T3CODE_CLI_PATH: "/nonexistent/t3" },
      platform: process.platform,
      config: { t3Home: null, t3Target: null },
      run,
      exists: only("/nonexistent/t3"),
    });
    expect(target).toMatchObject({
      id: "native",
      running: true,
      origin: t3.origin,
      serverVersion: "0.1.13",
      cli: { via: "exec", file: "/nonexistent/t3" },
    });
  });

  it("is not running when the record's pid is dead", async () => {
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    const home = fakeT3Home(mkdtempSync(join(tmpdir(), "hark-loc-")), { origin: t3.origin, pid });
    const target = await locateNative({
      env: { T3CODE_HOME: home },
      platform: process.platform,
      config: { t3Home: null, t3Target: null },
      run,
      exists: () => false,
    });
    expect(target).toMatchObject({ running: false, origin: null, cli: null });
  });

  it("is not running when something else answers on the recorded port", async () => {
    const { createServer } = await import("node:http");
    const other = createServer((_q, r) => r.writeHead(404).end());
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
    const home = fakeT3Home(mkdtempSync(join(tmpdir(), "hark-loc-")), { origin });
    const target = await locateNative({
      env: { T3CODE_HOME: home },
      platform: process.platform,
      config: { t3Home: null, t3Target: null },
      run,
      exists: () => false,
    });
    other.close();
    expect(target.running).toBe(false);
  });

  it("reads config.t3Home before T3CODE_HOME", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hark-loc-"));
    const home = fakeT3Home(dir, { origin: t3.origin });
    mkdirSync(join(dir, "elsewhere"));
    const target = await locateNative({
      env: { T3CODE_HOME: join(dir, "elsewhere") },
      platform: process.platform,
      config: { t3Home: home, t3Target: null },
      run,
      exists: () => false,
    });
    expect(target).toMatchObject({ home, running: true });
  });
});

describe("versions and selection", () => {
  it("compares the numeric x.y.z", () => {
    expect(versionSupported("0.1.13")).toBe(true);
    expect(versionSupported("0.1.9")).toBe(false);
    expect(versionSupported("0.2.0-nightly.3")).toBe(true);
    expect(versionSupported("1.0.0")).toBe(true);
    expect(versionSupported(null)).toBe(true);
  });

  const target = (id: string, running: boolean): T3Target => ({
    id,
    kind: id === "native" ? "native" : "wsl",
    label: id,
    home: "/h",
    origin: running ? "http://x" : null,
    running,
    serverVersion: null,
    cli: null,
  });

  it("selects the configured target, else the running native one, else the only running one", () => {
    const targets = [target("native", false), target("wsl:Ubuntu", true)];
    expect(selectTarget(targets, null)?.id).toBe("wsl:Ubuntu");
    expect(selectTarget(targets, "native")?.id).toBe("native");
    expect(selectTarget([target("native", true), target("wsl:Ubuntu", true)], null)?.id).toBe(
      "native",
    );
    expect(selectTarget([target("native", false)], null)?.id).toBe("native");
  });

  it("knows an address on this computer", () => {
    for (const origin of ["http://127.0.0.1:3773", "http://localhost:1", "http://[::1]:3773"])
      expect(isLoopbackOrigin(origin)).toBe(true);
    for (const origin of ["http://100.64.0.7:3773", "https://t3.example", "http://127.evil.test"])
      expect(isLoopbackOrigin(origin)).toBe(false);
  });

  it("resolves T3 Code's address: configured, then where a local sign-in's T3 Code runs now", () => {
    const targets = [target("native", true)];
    const local = "http://127.0.0.1:9";
    const resolve = (input: Partial<Parameters<typeof resolveT3Origin>[0]>) =>
      resolveT3Origin({ configured: null, grantOrigin: local, targets, t3Target: null, ...input });
    expect(resolve({ configured: "http://c" })).toBe("http://c");
    // T3 Code moved port since the sign-in.
    expect(resolve({})).toBe("http://x");
    expect(resolve({ targets: [target("native", false)] })).toBe(local);
    expect(resolve({ targets: null })).toBe(local);
    expect(resolve({ grantOrigin: null })).toBe("http://x");
  });

  it("keeps a sign-in made at another computer's address there, whatever runs here", () => {
    const targets = [target("native", true)];
    const remote = "http://100.64.0.7:3773";
    expect(
      resolveT3Origin({ configured: null, grantOrigin: remote, targets, t3Target: null }),
    ).toBe(remote);
    // A WSL sign-in records its target, and its address changes: it follows the target.
    expect(
      resolveT3Origin({
        configured: null,
        grantOrigin: "http://172.20.0.2:3773",
        targets: [target("native", false), target("wsl:Ubuntu", true)],
        t3Target: "wsl:Ubuntu",
      }),
    ).toBe("http://x");
  });
});

describe.skipIf(process.platform === "win32")("the runner's timeout", () => {
  it("ends the wait even when the command's own child keeps the pipes open", async () => {
    const started = Date.now();
    const error = await defaultRun("/bin/sh", ["-c", "sleep 4 & wait"], { timeoutMs: 200 }).catch(
      (e: unknown) => e,
    );
    expect((error as Error).message).toBe("/bin/sh did not finish in 0.2 s");
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
