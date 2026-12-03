import { describe, expect, it } from "vitest";

import { createLocalSignInCode } from "../src/local-t3.ts";
import {
  locateT3,
  parseWslList,
  parseWslProbe,
  t3Invocation,
  WSL_PROBE,
  wslWanted,
} from "../src/t3-locate.ts";
import { fakeRun } from "./fakes.ts";

const HOME = "C:\\Users\\u\\.t3";
const SETTINGS = `${HOME}\\userdata\\desktop-settings.json`;
const env = { USERPROFILE: "C:\\Users\\u", Path: "" };

function files(contents: Record<string, string>) {
  return (path: string) => contents[path] ?? null;
}

/** A T3 Code server answering its identity only at the given origins. */
function t3At(...origins: string[]): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (!origins.includes(url.origin)) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ resource_name: "T3 Code" }), { status: 200 });
  }) as typeof fetch;
}

const probeOutput = (lines: string[]) => `${lines.join("\n")}\n`;
const RECORD = JSON.stringify({
  pid: 4242,
  port: 3773,
  origin: "http://0.0.0.0:3773",
  serverVersion: "0.1.14",
});

describe("when Hark looks at WSL", () => {
  it("only when T3 Code's settings enable its WSL backend, or a WSL target was chosen", () => {
    const config = { t3Home: null, t3Target: null };
    expect(wslWanted({ config, read: files({}) }, HOME)).toBeNull();
    expect(
      wslWanted({ config, read: files({ [SETTINGS]: '{"wslBackendEnabled":false}' }) }, HOME),
    ).toBeNull();
    expect(
      wslWanted(
        { config, read: files({ [SETTINGS]: '{"wslBackendEnabled":true,"wslDistro":"Ubuntu"}' }) },
        HOME,
      ),
    ).toEqual({ distro: "Ubuntu" });
    expect(wslWanted({ config, read: files({ [SETTINGS]: '{"wslMode":"wsl"}' }) }, HOME)).toEqual({
      distro: null,
    });
    expect(
      wslWanted({ config: { t3Home: null, t3Target: "wsl:Debian" }, read: files({}) }, HOME),
    ).toEqual({ distro: "Debian" });
  });
});

describe("the WSL probe", () => {
  it("is the script of §8.3, sent on stdin of a login shell", async () => {
    const { run, calls } = fakeRun(() => ({ code: 0, stdout: "" }));
    await locateT3({
      env,
      platform: "win32",
      config: { t3Home: null, t3Target: "wsl:Ubuntu" },
      run,
      read: files({}),
      exists: () => false,
      fetchImpl: t3At(),
    });
    expect(calls[0]).toMatchObject({
      file: "C:\\Windows\\System32\\wsl.exe",
      args: ["-d", "Ubuntu", "--", "bash", "-l", "-s"],
      input: WSL_PROBE,
    });
  });

  it("parses the probe's output; the first cli line wins", () => {
    expect(
      parseWslProbe(
        probeOutput([
          "home:/home/u/.t3",
          `record:${RECORD}`,
          "alive:1",
          "cli:/home/u/.t3/wsl-runtime/abc/t3",
          "cli:/home/u/.local/bin/t3",
          "ip:172.20.1.5",
        ]),
      ),
    ).toEqual({
      home: "/home/u/.t3",
      record: JSON.parse(RECORD),
      alive: true,
      cli: "/home/u/.t3/wsl-runtime/abc/t3",
      ip: "172.20.1.5",
    });
  });

  const probe = (lines: string[]) =>
    fakeRun((call) => (call.input === WSL_PROBE ? { stdout: probeOutput(lines) } : { code: 1 }))
      .run;
  const locate = (run: ReturnType<typeof probe>, fetchImpl: typeof fetch) =>
    locateT3({
      env,
      platform: "win32",
      config: { t3Home: null, t3Target: null },
      run,
      read: files({ [SETTINGS]: '{"wslBackendEnabled":true,"wslDistro":"Ubuntu"}' }),
      exists: () => false,
      fetchImpl,
    });
  const lines = [
    "home:/home/u/.t3",
    `record:${RECORD}`,
    "alive:1",
    "cli:/home/u/.t3/wsl-runtime/abc/t3",
    "ip:172.20.1.5",
  ];

  it("prefers loopback", async () => {
    const targets = await locate(
      probe(lines),
      t3At("http://127.0.0.1:3773", "http://172.20.1.5:3773"),
    );
    expect(targets.map((t) => t.id)).toEqual(["native", "wsl:Ubuntu"]);
    expect(targets[1]).toMatchObject({
      kind: "wsl",
      label: "WSL (Ubuntu)",
      home: "/home/u/.t3",
      running: true,
      origin: "http://127.0.0.1:3773",
      serverVersion: "0.1.14",
      cli: {
        via: "wsl",
        distro: "Ubuntu",
        file: "/home/u/.t3/wsl-runtime/abc/t3",
        home: "/home/u/.t3",
      },
    });
  });

  it("uses the distro's IP when loopback fails", async () => {
    const targets = await locate(probe(lines), t3At("http://172.20.1.5:3773"));
    expect(targets[1]).toMatchObject({ running: true, origin: "http://172.20.1.5:3773" });
  });

  it("a failing probe lists the target without self sign-in", async () => {
    const failing = fakeRun(() => {
      throw Object.assign(new Error("spawn wsl.exe ENOENT"), { code: "ENOENT" });
    }).run;
    const targets = await locate(failing, t3At());
    expect(targets[1]).toMatchObject({ id: "wsl:Ubuntu", running: false, cli: null });
    const stopped = await locate(probe(["home:/home/u/.t3", `record:${RECORD}`]), t3At());
    expect(stopped[1]).toMatchObject({ running: false, cli: null });
  });

  it("refuses a distro name T3 Code would not accept", async () => {
    const { run, calls } = fakeRun(() => ({ stdout: "" }));
    const targets = await locateT3({
      env,
      platform: "win32",
      config: { t3Home: null, t3Target: "wsl:bad;name" },
      run,
      read: files({}),
      exists: () => false,
      fetchImpl: t3At(),
    });
    expect(calls).toEqual([]);
    expect(targets[1]).toMatchObject({ running: false, cli: null });
  });
});

describe("signing in inside WSL", () => {
  it("runs t3 through the same login shell, values single-quoted", async () => {
    const cli = {
      via: "wsl" as const,
      distro: "Ubuntu",
      file: "/home/o'brien/t3",
      home: "/home/o'brien/.t3",
    };
    expect(
      t3Invocation(
        cli,
        ["auth", "pairing", "create", "--ttl", "5m", "--label", "Hark", "--json"],
        {},
        "ignored",
      ),
    ).toEqual({
      file: "C:\\Windows\\System32\\wsl.exe",
      args: ["-d", "Ubuntu", "--", "bash", "-l", "-s"],
      options: {
        env: {},
        input:
          "T3CODE_HOME='/home/o'\\''brien/.t3' '/home/o'\\''brien/t3' auth pairing create --ttl 5m --label Hark --json\n",
      },
    });
    const { run, calls } = fakeRun(() => ({ stdout: '{"id":"w1","credential":"WSLCODE12345"}' }));
    const issued = await createLocalSignInCode(cli, run, { env: {}, home: "ignored" });
    expect(issued.code).toBe("WSLCODE12345");
    expect(calls[0]?.input).toContain("auth pairing create");
  });
});

describe("wsl.exe --list --verbose", () => {
  it("parses UTF-16 output with the default marked", () => {
    const text =
      "\uFEFF  NAME            STATE           VERSION\r\n* Ubuntu          Running         2\r\n  Debian          Stopped         2\r\n  docker-desktop  Stopped         2\r\n";
    // As decoded from UTF-16LE bytes read as UTF-8: every other character is NUL.
    const garbled = [...text].map((char) => `${char}\u0000`).join("");
    expect(parseWslList(garbled)).toEqual([
      { name: "Ubuntu", isDefault: true },
      { name: "Debian", isDefault: false },
      { name: "docker-desktop", isDefault: false },
    ]);
    expect(parseWslList(text)).toHaveLength(3);
  });
});
