# Hark desktop — the gateway as a Mac and Windows app

Spec v1.1 · 2026-12-03 · implemented as v0.2.0, unsigned (see §0) · companion to [SPEC.md](SPEC.md), which stays the reference for the gateway, the call loop and the clients. Same naming policy as SPEC.md: "Hark" is unofficial and not affiliated with T3 Tools.

Download, open, talk. The desktop app is the Hark gateway with a window, a tray icon and an installer: it runs the gateway inside itself, signs in to the T3 Code on the same computer without a code, holds the OpenAI key, shows the call UI without pairing, and pairs phones from a QR code. It adds no agent logic and no second copy of the web app.

---

## 0. Status (v0.2.0)

Build steps 1–10 and 12 of §14 are built. Step 11 is built up to signing: `updates.ts` and `release.yml` exist and are wired to the secrets of §12.3, but no signing identity exists yet (§16), so nothing has been signed, notarized, released or updated from one version to the next. The owner's open questions of §16 were answered with this spec's own choices (see 0.4). Gateway, web, core and desktop are at 0.2.0 (D15).

### 0.1 What was verified, and how

"Mac" means macOS 27.2 on Apple silicon, the implementer's machine, with a temporary `HARK_HOME` and T3 home, free ports and the fake sealer in every run; nothing touched the real `~/.hark`, `~/.t3`, port 3774, the LaunchAgent, Tailscale Serve or the login keychain. "CI" means GitHub's `macos-latest` and `windows-latest` runners in `.github/workflows/ci.yml`.

| Step | What                                                                                                                   | Verified by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | `service.ts`, `lib.ts`, `mountWeb`, `createStaticApp`, `host` and `instance`, `log.setSink`, wording by audience       | The 74 existing gateway tests and core tests unchanged and green; `hark doctor`, `devices`, `revoke`, `--version` and `serve` (start, health, SIGTERM) run from the old and new source on the same temporary home print the same lines, apart from the new health fields. New tests for the static app and for `describeError`/`describeNotice` per audience.                                                                                                                                                                                                                                        |
| 2    | Trusted requests, admin routes, vault, lock, CLI of §5.4                                                               | Vitest with a fake sealer: trusted vs untrusted, every admin route 404 without the scheme's env even with a device token, a trusted event stream that outlives heartbeats, vault split/adopt/clear/unreadable, lock held/stale/taken over/own pid, a second gateway blocked on the same home and not on another, a 0.1.0 gateway on the port, unreadable files; `hark serve` refusing under the app's lock, `hark login` refusing while the app keeps the sign-in, `hark doctor`'s "kept by the app" lines, as child processes.                                                                      |
| 3    | Locating T3 Code, the `cmd` runner, liveness, live origin, `revokeToken`, `signIn`, renewal, T3 admin routes           | Fake-runner tests for every row of §8.2 on both platforms and every code of §8.5 against the fake T3's new sign-in endpoints; renewal at 6 days left signs in at the same level and revokes the old token; a dead pid and an impostor on the port give `running: false`; `hark login` end to end against the fake T3 with a stub `t3`. On `windows-latest` a `t3.cmd` stub in a folder whose name has a space runs through the real `cmd.exe` and its JSON is read (CI).                                                                                                                             |
| 4    | `apps/desktop` shell, boot, scheme, window, bridge, prefs, log, single instance, `--self-test`; `DesktopApp`           | `--self-test` unpackaged on the Mac and on both CI runners. Playwright (Mac and CI): the window reaches the call screen with no pairing; a held lock shows the blocked screen, **Try again** recovers once it is gone, **Stop it and continue** stops the holder; a bad `config.json` shows its screen; the TCP listener keeps its rules (401 without a token, 404 on `/v1/admin`). The dev run is the same `electron .` the tests launch.                                                                                                                                                           |
| 5    | The call: device choice, track replacement, microphone bridge, sleep blocker, hide on close, call reports and commands | Unit tests for the track replacement and its failure notice, and for the main process's call tracker. The loopback call test of §15 (Mac and CI): **Call** reaches "Listening" over real WebRTC with a second hidden window as the OpenAI peer, a transcript shows as a caption, the sleep blocker is on, the call is still connected (and audio still flowing) 5 seconds after the window is closed, and a `hang-up` command ends it.                                                                                                                                                               |
| 6    | Setup and Settings                                                                                                     | Playwright against fakes (Mac and CI): an empty home completes setup with a fake `t3` and the fake models endpoint and lands on the call screen; a home with a CLI copy shows "Existing setup" and adopts it into the vault; a rejected key, a stopped T3 Code (which then continues by itself) and a Hark code pasted as a T3 code each show their text; Settings edits `config.json`, runs the checks, and disconnecting reopens setup.                                                                                                                                                            |
| 7    | Tray, shortcuts, start at login, application menu, close notice                                                        | Unit tests for the menu model per `TrayState` and for shortcut registration. Playwright through the main process: the tray menu idle, in setup and during a real call; a combination already held reports inactive and Settings says so; the login item (recorded, not set: only a packaged app changes login items); the close notice.                                                                                                                                                                                                                                                              |
| 8    | Pairing sheet, devices, `remote.ts`, remote admin routes                                                               | Fake-runner tests for each state of §10 from the recorded JSON shapes, `serve --bg` on the first free port from 8443, `off`, and the refusal mappings (nothing quoted from stderr). Playwright: with a `publicUrl`, the code from the sheet pairs through the TCP listener, the sheet shows "Paired: Safari on iOS", the device's token cannot reach `/v1/admin`, and revoking it in Settings ends its access.                                                                                                                                                                                       |
| 9    | WSL probe, `wsl` runner, chooser                                                                                       | Fake `wsl.exe` tests: when to look, the exact probe script on stdin, parsing, loopback preferred, the distro's IP when loopback fails, a failing probe gives `selfSignIn: false`, a refused distro name, the quoting of the sign-in command, the UTF-16 distro list.                                                                                                                                                                                                                                                                                                                                 |
| 10   | Icons, electron-builder config, fuses, the `desktop` CI job                                                            | Unsigned packaged universal app on the Mac and on `macos-latest`: `lipo -archs` prints `x86_64 arm64`, the asar is 2 MB with no `node_modules`, `--self-test` passes, and with `ELECTRON_RUN_AS_NODE=1` and an `-e` script the app ignores both and runs itself (the same check fails, as it should, on plain Electron). On the Mac the dmg, zip, blockmaps and `latest-mac.yml` also build. On `windows-latest` the unsigned per-user NSIS installer (`Hark-0.2.0-win-x64.exe`) and its blockmap build, and the packaged `Hark.exe` passes `--self-test` and ignores `ELECTRON_RUN_AS_NODE=1` (CI). |
| 11   | `updates.ts`, release workflow                                                                                         | Unit tests for the update state. The updater is bundled and stays off outside a packaged real run. `release.yml` was checked as YAML but has never run: it needs a `v*` tag, which was not created.                                                                                                                                                                                                                                                                                                                                                                                                  |
| 12   | README, SECURITY.md, SPEC.md pointers                                                                                  | Written; the README's first screen is the desktop quick start.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

Totals at the end of the build: 156 gateway tests (3 opt-in ones skipped), 23 core, 3 web, 23 desktop unit tests, 19 Playwright tests, and the self-test unpackaged and packaged. The packaged self-test and a dev run on the Mac created no "Hark Safe Storage" keychain entry.

### 0.2 Still needs a person, signing, or Windows with T3 Code

| Check                                                                                                                                                                             | Why it was not run                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| A real call: real microphone and speakers, window hidden for a minute, echo cancellation on laptop speakers (Mac and Windows)                                                     | Needs a person and an OpenAI key. The loopback test uses Chromium's fake device.     |
| The macOS microphone prompt, a refusal and recovery; the Windows privacy switch off and on                                                                                        | System prompts need a person.                                                        |
| The local sign-in from inside the app with the real `t3`: `HARK_E2E_REAL_SIGNIN=1 HARK_E2E_T3_HOME=~/.t3 pnpm --filter @hark/gateway exec vitest run test/real-t3-signin.test.ts` | It creates (and then revokes) a credential in T3 Code's store; left for the owner.   |
| `safeStorage`: no keychain prompt on first save, none after a signed update; the "Hark Safe Storage" entry; DPAPI round trip                                                      | Would write to the login keychain; needs a signed build.                             |
| Signing and notarization, Gatekeeper and SmartScreen on clean machines, an update from one release to the next                                                                    | No signing identities (§16). The release workflow has never run.                     |
| Windows with T3 Code installed: `t3.cmd` from T3 Code's own launcher, the tray and title-bar overlay, the NSIS install                                                            | CI has no T3 Code and no desktop session to look at.                                 |
| WSL with T3 Code's WSL backend: sign-in without a code                                                                                                                            | Needs Windows, WSL and T3 Code together. The README says WSL may need a pasted code. |
| **Turn on phone access** on a machine without a Serve entry, then a real phone over Tailscale                                                                                     | Would change the owner's Serve configuration.                                        |
| Replacing the README's LaunchAgent from the app (`launchctl bootout` and `disable`)                                                                                               | Would stop the owner's running gateway.                                              |
| Start at login (macOS `wasOpenedAtLogin`, Windows `--hidden`), the icons in light and dark, a shortcut clash with another app                                                     | Needs a login cycle and a person looking.                                            |
| A first run on a machine that never had Hark                                                                                                                                      | Needs a clean machine.                                                               |

### 0.3 The spikes behind the design

Before the build, each claim the design rests on was marked:

- **V** — run on a Mac (macOS 27.2, arm64) on 2026-12-03, in throwaway spikes outside the repo, with a separate `HARK_HOME` and port.
- **S** — read in source (Hark at `08fd856`, T3 Code at `ca81b7b`) or in a package's shipped schema; not run.
- **A** — assumed from documentation. The build step that must confirm it is named in §14.

| Claim                                                                                                                                                                                                                                                                                                                                                             | Status |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Electron 45.6.0 ships Node 24.23.0 and Chromium 156.0.8078.114. The gateway needs Node 22.6 or later.                                                                                                                                                                                                                                                             | V      |
| The gateway (`Gateway`, `createApp`, `serve`) runs inside Electron's main process from one ESM bundle of 498 KB (gateway, hono, ws, zod) and listens on TCP as it does today.                                                                                                                                                                                     | V      |
| A privileged custom scheme whose handler calls the gateway's Hono app directly (`app.fetch(request, env)`) serves the unmodified web app: secure context, `getUserMedia` and `RTCPeerConnection` present, GET/POST/DELETE with JSON bodies, the gateway's CSP in force (`'self'` matches the scheme, a fetch to the TCP listener is blocked).                     | V      |
| Server-sent events arrive progressively over that scheme through `XMLHttpRequest`, the way `@hark/core` reads them (keepalives seen at 1 s, 2 s, 3 s).                                                                                                                                                                                                            | V      |
| Electron does not abort the handler's `Request` when the page cancels a stream. The gateway's event loop notices at its next write, so an abandoned stream is released within one heartbeat (25 s in production).                                                                                                                                                 | V      |
| In a window that was never shown, with `backgroundThrottling: false`: a WebRTC call to a loopback peer connects, the data channel echoes, audio packets arrive at 50 per second, timers are not throttled, `document.visibilityState` stays `visible`. Chromium's fake capture device was used, not a real microphone.                                            | V      |
| The same flow passes from a packaged app (electron-builder 26.18.0 `--dir`, arm64, ad-hoc signed) with the web app inside `app.asar` (958 KB) and these fuses: `runAsNode` off, `onlyLoadAppFromAsar` on, `enableEmbeddedAsarIntegrityValidation` on, Node options and inspect arguments off. `ELECTRON_RUN_AS_NODE=1` is then ignored.                           | V      |
| With an ESM main file, a top-level `await app.whenReady()` never resolves: Electron holds `ready` until the entry module has finished evaluating.                                                                                                                                                                                                                 | V      |
| electron-updater 6.8.11 bundles into the main file (520 KB with tsdown) and loads; outside a packaged app it skips the check. The packaged app needs no `node_modules`.                                                                                                                                                                                           | V      |
| playwright-core 1.65.2 launches and drives an Electron 45 app with an ESM main, a hidden window and a custom scheme, and can run code in the main process.                                                                                                                                                                                                        | V      |
| `globalShortcut.register` returns `true` on macOS from a fresh, unsigned binary with no permission step. The `electron` package has no install script: the binary is fetched on first use.                                                                                                                                                                        | V      |
| On macOS T3 Code's desktop app writes its `t3` launcher to `~/.t3/bin/t3` (a shell script carrying a marker line) and links `~/.local/bin/t3` to it. `server-runtime.json` holds `pid`, `host`, `port`, `origin`, `serverVersion`.                                                                                                                                | V      |
| `tailscale status --json` gives `BackendState`, `Self.DNSName` (trailing dot) and `Self.CapMap.https`; `tailscale serve status --json` gives `TCP` by port and `Web["<name>:<port>"].Handlers["/"].Proxy`. A stale second CLI prints its version warning on stderr, not stdout. The README's port 8443 is not always free.                                        | V      |
| electron-builder 26.18.0 accepts `electronFuses`, `mac.notarize` (driven by `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`), `win.azureSignOptions`, `nsis.oneClick`. Its default mac entitlements do not include the microphone.                                                                                                                        | S      |
| Electron 45's own typings: `autoplayPolicy` defaults to `no-user-gesture-required`; `getMediaAccessStatus` reflects Windows' global microphone switch for desktop apps; `askForMediaAccess` is macOS-only and never prompts a second time; `wasOpenedAtLogin` is reported on macOS; login-item `args` are Windows-only; `speaker-selection` is a permission name. | S      |
| On Windows T3 Code uses `%USERPROFILE%\.t3`, writes `bin\t3.cmd`, and its installer script writes `%USERPROFILE%\.local\bin\t3.cmd`. With a WSL backend the server runs inside the distro with its own `~/.t3`.                                                                                                                                                   | S      |
| T3 Code derives the OAuth issuer and resource from the request's origin, requires the same origin for the whole sign-in, and issues a session token that is not tied to an origin afterwards. `POST /oauth/mcp/revoke` ends a token.                                                                                                                              | S      |

The build confirmed the A-marked claims it could reach (0.1); the rest are in 0.2.

### 0.4 Choices and deviations

The open questions of §16 were not answered before the build; it takes this spec's own choice for each: secrets move into the vault on adoption; renewal is silent; start at login and the call shortcut are on by default (the Finish screen's two checkboxes); the LaunchAgent and Tailscale actions run on a click with the command shown; WSL ships untested with the pasted-code fallback; one universal macOS build; the current look; app id `dev.hark.desktop`, name `Hark`; both platforms build unsigned for now.

Where the build differs from the text above, and why:

| Where       | Deviation                                                                                                                                                                                                               | Reason                                                                                                                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §5.2        | The wording lives in `@hark/core/messages.ts` (re-exported by `api.ts`); `NoticeCode` adds `secret_unreadable` and `microphone_lost`.                                                                                   | The gateway needs `describeNotice` for the text it broadcasts, and `api.ts` needs DOM types the gateway does not have.                                                                               |
| §5.1.1, §14 | `signIn` came with step 3, not step 1; it also returns the target it chose.                                                                                                                                             | It is built on `locateT3`, which is step 3. The caller updates `config.t3Target` from it.                                                                                                            |
| §5.1.2      | `AdminStatus.secrets.cliCopyDetail` (the CLI copy's access level, expiry and key hint); two more routes: `POST /listen/retry` and `GET /t3/wsl-distros`.                                                                | The "Existing setup" screen shows those rows; **Try again** for a busy port (§11.6) and the WSL distro list (§11.1) need a route each.                                                               |
| §6.3        | The bridge adds `app.openExternal(url)` (https only) and `app.quit()`.                                                                                                                                                  | Links from the page, and **Quit Hark** on the blocked screen.                                                                                                                                        |
| §7.4, §15   | The end-to-end tests (`HARK_E2E=1`, unpackaged only) use a reversible fake sealer, not "no sealer".                                                                                                                     | Step 6 must test adoption into the vault; the fake never touches a keychain. Development runs and `--self-test` still have no sealer.                                                                |
| §7.3        | The LaunchAgent row applies only when `HARK_HOME` is unset (the default `~/.hark`).                                                                                                                                     | The README's LaunchAgent serves the default folder; a test or second profile must never be offered to stop it.                                                                                       |
| §8.4        | `hark login` also revokes the sign-in it replaces.                                                                                                                                                                      | Same reason as step 4 of the app's sign-in: T3 Code's list should not fill with dead entries.                                                                                                        |
| §10         | `HARK_TAILSCALE` names the Tailscale CLI (or `none`).                                                                                                                                                                   | The tests must never read or change the machine's Tailscale.                                                                                                                                         |
| §6.5        | `--self-test` also points `T3CODE_HOME` at its temporary folder, writes its result to `--self-test-out=<file>`, and gives up after 2 minutes; `scripts/self-test.mjs` runs it (`--as-node` adds the run-as-node check). | It checks the app, not the machine's T3 Code; a packaged Windows app may have no usable stdout.                                                                                                      |
| §6, §12.1   | The tray images are copied to `dist/tray`; the main bundle is 1.3 MB (with electron-updater), the asar 2 MB.                                                                                                            | The asar holds only `dist/**` and `package.json`.                                                                                                                                                    |
| §6.5        | `launchAtLogin` defaults to false and the login item is only set once setup is finished; only a packaged app changes login items.                                                                                       | The Finish screen turns it on (the default of §16 question 5); development and test runs must not add Electron to the login items.                                                                   |
| §12.2       | Unsigned macOS builds are signed ad hoc and run **without** the hardened runtime; signed builds keep it. Fuses also set `enableCookieEncryption: false` and `resetAdHocDarwinSignature` for unsigned builds.            | An ad-hoc signature with the hardened runtime needs `disable-library-validation`, which this spec rules out (electron-builder warns that the app would not launch). The extra fuses are the spike's. |
| §12.1       | `pnpm --filter @hark/desktop run pack` (with `run`).                                                                                                                                                                    | `pnpm pack` is pnpm's own command.                                                                                                                                                                   |
| §12.5       | With no macOS signing secrets the release workflow builds nothing for macOS and drafts nothing; Windows builds unsigned without its secrets but is not drafted either.                                                  | The owner asked that a missing identity neither fails the workflow nor publishes anything; an unsigned Mac app must never reach the update feed.                                                     |
| §9          | Microphone status is reported as `granted` in end-to-end runs.                                                                                                                                                          | Chromium's fake device needs no permission, and a test must never show the macOS prompt.                                                                                                             |

SPEC.md §12 questions 1–5 (GPT-Live behaviour inside a real session) stay open and are not affected by this spec.

---

## 1. Decisions

| #   | Decision                                                                                                                                                                                                                         | Reason                                                                                                                                                                                                                                                                                                                                                |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | **Electron**, packaged with **electron-builder**, updated with **electron-updater**. Pin the newest stable 45.x at implementation time.                                                                                          | Hark is a live voice call: one WebRTC engine on both platforms (the Chromium the web app is already verified on) matters more than size. Electron's main process is Node, so the gateway runs unchanged. It is also what T3 Code ships, so its packaging answers can be reused. §17 compares Tauri and the rest.                                      |
| D2  | The gateway runs **inside the main process**. No child process, no service.                                                                                                                                                      | It is 3,000 lines with no native modules. In-process, setup and pairing are function calls on the objects the CLI already uses, and quitting the app stops the gateway. A child process (T3 Code's choice for a server ten times this size) would need a control protocol and a way to hand over secrets, and would not keep a call alive any better. |
| D3  | The window loads `apps/web` from **`hark-app://app`**, a custom scheme whose handler calls the gateway's Hono app directly and marks the request **trusted**. Trusted requests need no device token.                             | The local UI has no token to store or leak and no dependency on a port. Pairing disappears because the request can only come from the app's own window. The TCP listener keeps today's rules for everyone else.                                                                                                                                       |
| D4  | Setup, pairing and settings are **gateway routes under `/v1/admin`**, answered only for trusted requests. The Electron bridge carries only what a web page cannot do.                                                            | The network-reachable API gains no new powers. Admin routes are plain Hono handlers, so they are tested in the gateway's existing harness without Electron.                                                                                                                                                                                           |
| D5  | **One gateway per Hark home**, enforced by a lock file. The app uses `~/.hark`, the CLI's folder. It replaces a running `hark serve`; it never attaches to one.                                                                  | Sharing the folder means an existing install keeps its paired phones, public address and history. Two gateways on one folder would both follow T3 Code's events and overwrite each other's `state.json`. Attaching to a foreign gateway would double the test matrix and bring version skew.                                                          |
| D6  | The app keeps the OpenAI key and the T3 Code token **sealed with Electron `safeStorage`** in `~/.hark/vault.json`. `credentials.json` keeps devices and pairing codes, and stays the CLI's own store.                            | On macOS a sealed key is out of reach of other programs running as the same user, which includes coding agents T3 Code runs. `safeStorage` is what T3 Code uses for its own tokens. A shared OS-keychain entry readable by the CLI would prompt on every Node upgrade and protect nothing once allowed.                                               |
| D7  | The app signs in to T3 Code through T3 Code's own **`t3` command**, on macOS, Windows and WSL, and **renews the 30-day sign-in by itself** at the level the user chose.                                                          | This is the route `hark login` already uses; whoever can run `t3` already controls T3 Code. The person this is for never sees a code, an approval page or an expiry.                                                                                                                                                                                  |
| D8  | Presence: closing the window **hides** it; a tray icon; two global shortcuts (call or hang up, and mute while on a call); start at login.                                                                                        | The call lives in the window's page, so the window must outlive being closed; a hidden window keeps a call running (§0). These four are what make a voice tool reachable without finding its window.                                                                                                                                                  |
| D9  | Phones pair from a QR code in the app. The HTTPS address comes from **Tailscale Serve**, which the app can turn on with one click when Tailscale is running, or from an address the user types. No relay, no plain-HTTP pairing. | A phone's browser only opens the microphone over HTTPS. Running the README's own `tailscale serve` command for the user removes the chore without pretending Hark provides a tunnel.                                                                                                                                                                  |
| D10 | Packaging: one **universal** macOS build (dmg and zip), one **x64 NSIS** installer for Windows (per user, no administrator rights). Hardened fuses. The app ships **no `node_modules`**.                                         | One download per platform. Everything bundles into two files, which avoids the staging step T3 Code needs to package a pnpm workspace.                                                                                                                                                                                                                |
| D11 | Updates come from **GitHub Releases**. A release is built as a draft, tried, then published. The app downloads in the background and installs on quit or on request, never during a call.                                        | A published release is what the updater sees, so the draft is the safety catch.                                                                                                                                                                                                                                                                       |
| D12 | The app does **not** ship a `hark` command, and the run-as-node fuse is **off**.                                                                                                                                                 | With that fuse on, any program could run its own script as the signed app and read the sealed key, which would void D6. The CLI stays a separate install for headless hosts.                                                                                                                                                                          |
| D13 | Product name `Hark`, app id `dev.hark.desktop`, own icon. No T3 name, logo or icon in the name, installer or artwork. The first-run screen and the About panel carry the plain-text unofficial statement.                        | T3 Code's `TRADEMARK.md` allows factual references and requires other branding and a prominent unofficial notice.                                                                                                                                                                                                                                     |
| D14 | No telemetry and no crash upload. Logs stay in `~/.hark/hark.log`.                                                                                                                                                               | The app sits between a microphone and a machine that runs code.                                                                                                                                                                                                                                                                                       |
| D15 | One version number for gateway, web, core and desktop. This work ships as **0.2.0**.                                                                                                                                             | The updater compares the desktop version, and the app is the gateway.                                                                                                                                                                                                                                                                                 |

---

## 2. What the analysis found

### 2.1 Hark 0.1.0, seen from a desktop user

| Finding                                                                                                                                              | Where                                            | Consequence                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Using Hark on its own machine takes `hark login`, a running `hark serve`, `hark pair`, and a link. The README has users write a LaunchAgent by hand. | `README.md`                                      | D2, D3, D8.                                                                                                         |
| Every `/v1` route needs a device token, so even the local browser must pair.                                                                         | `server.ts:112`                                  | Trusted requests (§4.2).                                                                                            |
| Two different codes exist: T3 Code's sign-in code (12 characters) and Hark's pairing code (8).                                                       | `devices.ts`, T3 `contracts/src/auth.ts:293`     | The app never asks for a Hark code and only shows one beside a QR. A pasted code of the wrong kind is named (§8.5). |
| `serve`, `login` and `doctor` are written inside `cli.ts`, mixed with printing and `process.exit`. The package exports only a `bin`.                 | `cli.ts`, `package.json`                         | Extract them (§5.1).                                                                                                |
| `discoverT3Origin` trusts the `origin` in `server-runtime.json` without checking that the server is alive, then sends the bearer token there.        | `state.ts:271`                                   | Check the pid first, as T3 Code's own code says to (§8.1).                                                          |
| `localT3Cli` looks only for `$T3CODE_HOME/bin/t3`, and `execFile` runs it directly.                                                                  | `local-t3.ts`                                    | On Windows the file is `t3.cmd`, and Node refuses to spawn `.cmd` files without a shell (§8.2).                     |
| The gateway uses the origin stored at sign-in before the live one.                                                                                   | `gateway.ts:109`                                 | A T3 Code that moved port, or a WSL address that changed, is not found. Resolve live first (§8.1).                  |
| `state.json` assumes one writer and nothing enforces it.                                                                                             | `state.ts:222`                                   | Lock file (§7.2).                                                                                                   |
| Messages tell the user to run commands: "Run `hark login` on the host".                                                                              | `core/api.ts`, `core/react.ts`, `gateway.ts`     | Wording depends on who runs the gateway (§5.2).                                                                     |
| The web app opens the default microphone and speaker only, and holds a screen wake lock during calls.                                                | `web/src/lib/rtc.ts`, `web/src/hooks/useCall.ts` | Device choice and loss handling (§9); no wake lock in the app.                                                      |
| `chmod 0600` protects `credentials.json` on macOS and Linux and does nothing on Windows, where the profile folder's permissions are the protection.  | `state.ts:22`                                    | Stated in §13; D6 covers the two secrets.                                                                           |

### 2.2 T3 Code's desktop app (the reference)

Source: `apps/desktop` and `scripts/` at `ca81b7b`. It pins Electron 44.10.1, electron-builder 26.16.1 and electron-updater 6.8.9.

| Finding                                                                                                                                                                                                                                  | Where                                                                              | Borrowed?                                                                                           |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| The renderer lives on `t3code://app`, a privileged scheme (`standard`, `secure`, `supportFetchAPI`, `corsEnabled`, `stream`) registered before `ready`, served by `protocol.handle` with a CSP.                                          | `electron/ElectronProtocol.ts`                                                     | **Yes**: same privileges and host check. Hark's handler calls the gateway instead of reading files. |
| The local window gets a bearer token from the main process, which trades a bootstrap secret for it. No pairing.                                                                                                                          | `backend/DesktopLocalEnvironmentAuth.ts`                                           | The idea. Hark needs no token at all because the gateway is in the same process.                    |
| The server is a child process started with `ELECTRON_RUN_AS_NODE=1`, a bootstrap document on file descriptor 3, readiness probes and restart backoff.                                                                                    | `backend/DesktopBackendManager.ts` (1,311 lines), `DesktopBackendConfiguration.ts` | **No** (D2, D12).                                                                                   |
| Its own secrets are sealed with `safeStorage` and stored in JSON files. `@napi-rs/keyring` is used only to read other browsers' keys when importing cookies.                                                                             | `settings/DesktopSavedEnvironments.ts`, `preview/BrowserImport/ChromiumKeys.ts`    | **Yes**: `safeStorage`. No keyring dependency.                                                      |
| Window: `contextIsolation`, `sandbox`, no Node integration, `backgroundThrottling: false`, new windows denied and web links opened outside, navigation limited to its own origin.                                                        | `window/DesktopWindow.ts`                                                          | **Yes**.                                                                                            |
| Single-instance lock; a second launch focuses the first.                                                                                                                                                                                 | `app/DesktopClerk.ts`                                                              | **Yes**.                                                                                            |
| `server-runtime.json` must only be believed while its `pid` is alive: "a killed server leaves its record behind, and another process may own its port by now".                                                                           | `apps/server/src/serverRuntimeState.ts`                                            | **Yes** (§8.1).                                                                                     |
| The `t3` launcher: `<T3 home>/bin/t3` (shell) or `<T3 home>\bin\t3.cmd`, each a run-as-node wrapper around the app's own executable. The standalone installer writes `~/.local/bin/t3` or `%USERPROFILE%\.local\bin\t3.cmd`.             | `app/DesktopCliShim.ts`, `scripts/install.sh`, `scripts/install.ps1`               | Used to find `t3` (§8.2). The wrapper pattern itself: **no** (D12).                                 |
| WSL: settings `wslBackendEnabled`, `wslOnly`, `wslDistro`; the server binds `0.0.0.0` inside the distro and uses the distro's own T3 home; scripts reach the distro on stdin of `wsl.exe -- bash -l -s`; the distro's IP is preferred.   | `wsl/*`, `backend/DesktopBackendConfiguration.ts`                                  | The facts, through one probe script (§8.3). None of the runtime install machinery.                  |
| Updates: electron-updater with the GitHub provider, plus channels, a custom feed, release notes and managed policy.                                                                                                                      | `updates/*` (about 2,700 lines)                                                    | electron-updater and the GitHub provider only.                                                      |
| Packaging: a 4,000-line script stages a flat app folder for electron-builder. mac `dmg` and `zip`, `NSMicrophoneUsageDescription`, entitlements with `com.apple.security.device.audio-input`, NSIS `differentialPackage`, Azure signing. | `scripts/build-desktop-artifact.ts`, `docs/operations/03_release.md`               | The values and the secret names (§12). No staging script (D10).                                     |
| Login-shell environment discovery, so a Finder launch sees the user's `PATH`.                                                                                                                                                            | `shell/DesktopShellEnvironment.ts` (849 lines)                                     | **No**: Hark calls `t3` and `tailscale` by absolute path.                                           |
| Tailscale: `status --json` fields, `serve --bg --https=<port>`, stderr diagnostics; default port 443.                                                                                                                                    | `packages/tailscale/src/tailscale.ts`                                              | Field names and diagnostics (§10). Hark leaves 443 to T3 Code.                                      |
| No tray. Its one global shortcut belongs to window capture.                                                                                                                                                                              | `snapShot/DesktopSnapShot.ts`                                                      | The tray is Hark's own.                                                                             |

### 2.3 Versions, from the npm registry on 2026-12-03

| Package               | Version | Note                                                                                  |
| --------------------- | ------- | ------------------------------------------------------------------------------------- |
| `electron`            | 45.6.0  | Published 2026-12-02. 44.12.0 and 43.8.13 are the newest of the two majors before it. |
| `electron-builder`    | 26.18.0 | Published 2026-10-20.                                                                 |
| `electron-updater`    | 6.8.11  | Published 2026-10-20.                                                                 |
| `playwright-core`     | 1.65.2  | End-to-end tests only.                                                                |
| `@tauri-apps/cli`     | 2.13.0  | Considered, §17.                                                                      |
| `@napi-rs/keyring`    | 2.1.2   | Considered, §17.                                                                      |
| `@electron-forge/cli` | 8.0.1   | Considered, §17.                                                                      |

Pin exact versions, as the repo does. `pnpm-workspace.yaml` already lists `minimumReleaseAgeExclude` entries; add one if pnpm refuses a version for being too new.

---

## 3. Scope

**In v1**

- macOS 12 or later (Apple silicon and Intel in one build) and Windows 10 or later (x64).
- The gateway inside the app, on the CLI's `~/.hark` and port.
- First run in the app: find T3 Code, choose the access level, connect without a code; OpenAI key; microphone. An existing CLI setup is adopted in one click.
- The call UI with no pairing; microphone and speaker choice; a microphone that disappears mid-call is replaced.
- Tray icon and menu; global shortcuts; start at login; calls continue with the window closed.
- Pair a phone from a QR code; list and revoke devices; phone address through Tailscale Serve or typed in.
- Signed, notarized macOS build; Windows installer; background updates from GitHub Releases.

**Out of v1, with the reason**

| Left out                                               | Reason                                                                                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| Attaching the app to a `hark serve` that keeps running | D5.                                                                                                                                   |
| A `hark` command shipped in the app                    | D12.                                                                                                                                  |
| T3 Code on another computer, from the app's UI         | The app is for the machine that runs T3 Code. `hark login --origin … --code …` still works, and the app adopts what it stored (§7.4). |
| Linux packages                                         | The gateway and a browser already cover Linux; tray and keychain differ per desktop there.                                            |
| Windows arm64 build                                    | The x64 build runs there under emulation, and nobody can test a native one yet.                                                       |
| Mac App Store, Microsoft Store                         | The App Store sandbox forbids running `t3` and `tailscale`.                                                                           |
| Desktop notifications for thread results               | T3 Code's own app already sends them. The tray says when updates are waiting.                                                         |
| A settings editor for every `config.json` key          | Settings covers what a call needs. The rest stays in the file, which Settings opens.                                                  |
| A system proxy for the gateway's requests              | Node's `fetch` ignores system proxy settings, as it does in the CLI.                                                                  |
| Approving permission prompts, wake word, telephony     | SPEC.md §3.                                                                                                                           |

**The candidate goals**

| Goal                                             | Outcome                                                                                               |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------- |
| App contains and runs the gateway                | Accepted (D2).                                                                                        |
| First-run setup in the app                       | Accepted, and extended: adoption of a CLI setup, and renewal without the user (D7).                   |
| Call UI with no pairing                          | Accepted (D3).                                                                                        |
| Pair a phone by QR; easier phone address         | Accepted; the address part is reshaped to what is honest (D9).                                        |
| Tray, shortcuts, start at login, calls that last | Accepted (D8). "Survives closing the window" means the window hides; quitting the app ends the call.  |
| Signed installers and auto-update                | Accepted for macOS, where both are impossible unsigned. Windows signing depends on a decision in §16. |

---

## 4. Architecture

```mermaid
flowchart LR
  subgraph App["Hark.app / Hark.exe"]
    subgraph Main["Main process (Node 24)"]
      gw["Gateway + Hono app (apps/gateway, unchanged core)"]
      sh["Shell: window, tray, shortcuts, updater, sealer"]
      ph["hark-app:// handler"]
      tcp["TCP listener 127.0.0.1:3774"]
    end
    subgraph Renderer["Window (Chromium, sandboxed)"]
      ui["apps/web build: call UI, setup, settings"]
      rtc["WebRTC: mic + speaker"]
    end
  end
  phone["Phone or other browser"]
  live["GPT-Live (OpenAI)"]
  t3["T3 Code :3773 (local or WSL)"]

  ui -->|"fetch / XHR, trusted"| ph --> gw
  ui <-->|"bridge: mic permission, tray state, prefs, updates"| sh
  phone -->|"HTTPS via Tailscale Serve, device token"| tcp --> gw
  rtc <-->|"audio + oai-events"| live
  gw <-->|"sessions + sideband"| live
  gw <-->|"/mcp on loopback"| t3
  gw -->|"runs t3, tailscale, wsl.exe"| t3
```

### 4.1 Processes

| Process              | Runs                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Main                 | The gateway, the Hono app, the TCP listener, and the shell modules of §6. One process, one event loop.                                                                         |
| Renderer             | The built `apps/web`, loaded from `hark-app://app/`. One window. It is hidden, never destroyed, until the app quits.                                                           |
| Short-lived children | `t3` (sign-in code), `tailscale` (status, serve), `wsl.exe` (WSL only), `launchctl` (replacing a LaunchAgent, on request). Each has a timeout and is started by absolute path. |

The main process installs `uncaughtException` and `unhandledRejection` handlers. An error that reaches them is logged with its stack, and the gateway is restarted in place (`stop()`, then `startGateway` again, keeping the lock). A second one within a minute shows the blocked screen of §11.6 with the message. This is the cost of D2: a bug in the gateway shares a process with the tray.

### 4.2 Who may call what

| Request arrives through                 | `c.env.trusted` | Origin check              | Authentication                                        | `/v1/admin/*` |
| --------------------------------------- | --------------- | ------------------------- | ----------------------------------------------------- | ------------- |
| `hark-app://app` (the app's own window) | `true`          | Skipped                   | None; the request acts as the built-in device `local` | Answered      |
| TCP listener (phones, browsers, CLI)    | absent          | As today (`server.ts:49`) | Bearer device token, as today                         | 404           |

- `trusted` is set in exactly one place: the scheme handler, in the main process, as the second argument of `app.fetch`. The Node server passes `{ incoming, outgoing }` there, so nothing sent over TCP can set it. The handler removes `origin`, `authorization`, `x-forwarded-host` and `x-forwarded-for` from the request before forwarding.
- The CSP the gateway already sends (`PAGE_CSP`) applies unchanged. `connect-src 'self'` holds because every request of the page goes to its own origin (verified).
- The window never loads anything else: navigation away from `hark-app://app` is cancelled, new windows are denied, and links with the `https:` scheme open in the default browser. Bridge calls are refused unless the sender frame's URL starts with `hark-app://app/`.
- The built-in device is `{ id: "local", name: "This computer" }`. It is not stored and cannot be revoked; `Gateway.endRevokedCall` skips it.

### 4.3 Life of the app

1. Launch. Before `ready`, synchronously and in this order: set the user-data folder when `HARK_HOME` is set (§7.1); register the scheme; add Chromium's fake-device switches when running `--self-test` or the end-to-end tests (§6.5, §15); take the single-instance lock, and quit if another instance holds it; on Windows `app.setAppUserModelId("dev.hark.desktop")`. Then `app.whenReady().then(start)`; never `await` it at top level (§0).
2. `start`: read `desktop.json`; build the sealer; boot the gateway (§7.3); register the scheme handler; create the window (not shown when started at login); build the tray; register shortcuts; start the updater.
3. The page calls `harkDesktop.boot.get()`. `running` leads to setup or the call screen according to `GET /v1/admin/status`; `blocked` leads to §11.6.
4. A call starts in the page exactly as in a browser (SPEC.md §4). The main process learns of it from the gateway's own hub, blocks system sleep while it lasts, and updates the tray.
5. Closing the window hides it. The gateway, the event streams and any call continue.
6. Quit (tray, menu, `Cmd+Q`, or an update): close the call with reason `shutdown`, flush state, close the listener, release the lock, exit. The whole sequence is capped at 5 seconds.

---

## 5. Changes to existing packages

The rule: operations move out of `cli.ts` so the CLI and the app call the same functions. No behaviour of `hark serve` changes except where listed in §5.4.

### 5.1 `apps/gateway`

| File                 | Change                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `lib.ts` (new)       | The library entry: re-exports what the app needs from the files below. `package.json` gains `"exports": { "./lib": "./src/lib.ts" }` beside `bin`, source-first like `@hark/core`.                                                                                                                                                                                                                                                              |
| `service.ts` (new)   | `startGateway(options)`, `signIn(context, request)` and `runDoctor(context)`, extracted from `commandServe`, `commandLogin` and `commandDoctor` (§5.1.1). They return values and throw `GatewayError`s; they never print, prompt or exit. `cli.ts` keeps argument parsing, prompts and printing.                                                                                                                                                |
| `server.ts`          | `Env` gains `Bindings: { trusted?: true }`. Trusted requests skip `sameOrigin`, get the `local` device, and keep their event stream without the token re-check. `GET /v1/health` adds `host` and `instance`. The static-file part becomes `mountWeb(app, webRoot)`, also used by the new `createStaticApp(webRoot)`, which serves the web app and answers every `/v1/*` with `503 gateway_down`.                                                |
| `admin.ts` (new)     | The routes of §5.1.2, mounted by `createApp` under `/v1/admin`, each answering 404 unless `c.env.trusted`.                                                                                                                                                                                                                                                                                                                                      |
| `state.ts`           | `Sealer`, the vault half of `CredentialStore` (§7.4), `acquireGatewayLock` (§7.2). `ConfigSchema` gains `t3Home` (string or null), `t3Target` (string or null) and `t3AutoRenew` (boolean, default true). `discoverT3Origin` is removed in favour of `t3-locate.ts`.                                                                                                                                                                            |
| `t3-locate.ts` (new) | `locateT3(options)` and `T3Target`, `T3Cli` (§8.1). Replaces `localT3Cli`.                                                                                                                                                                                                                                                                                                                                                                      |
| `local-t3.ts`        | `createLocalSignInCode(cli: T3Cli, run)` handles the three ways of running `t3` (§8.2, §8.3). The label becomes `Hark`, with no space.                                                                                                                                                                                                                                                                                                          |
| `t3.ts`              | `revokeToken(origin, token)`: `POST <issuer>/oauth/mcp/revoke`, form-encoded `token=…`, any failure ignored.                                                                                                                                                                                                                                                                                                                                    |
| `gateway.ts`         | Options `host` (`"app"` or `"cli"`, default `"cli"`), `sealer`, `preferStoredKey`, `run`. `setConfig(next)`. T3 origin resolved live (§8.1). The renewal timer (§8.4). `snapshot()` adds `host`. Notices carry a `code` and use the wording of §5.2. `GatewayErrorCode` gains the codes listed in §5.2.                                                                                                                                         |
| `milestones.ts`      | `announce` becomes a function, so `setConfig` takes effect.                                                                                                                                                                                                                                                                                                                                                                                     |
| `remote.ts` (new)    | Tailscale status and Serve (§10).                                                                                                                                                                                                                                                                                                                                                                                                               |
| `log.ts`             | `setSink(write)`, so the app can send log lines to `hark.log`.                                                                                                                                                                                                                                                                                                                                                                                  |
| `test/fakes.ts`      | `startFakeOpenAI` gains `answer?: (offerSdp: string) => Promise<string>` for the loopback call test (§15), and a `GET /v1/models/:id` route. `startFakeT3` gains the sign-in endpoints it lacks today: the two `/.well-known` documents (with `resource_name: "T3 Code"`), `/oauth/mcp/register`, `/decision`, `/token` and `/revoke`, with a list of issued and revoked tokens to assert on. A fake `Run` for `t3`, `tailscale` and `wsl.exe`. |

#### 5.1.1 `service.ts`

```ts
/** What an operation works on. The CLI builds one from the files; the app passes its running gateway's. */
export interface HarkContext {
  home: string;
  env: NodeJS.ProcessEnv;
  config: Config;
  credentials: CredentialStore;
  run: Run; // §8.1
  fetchImpl?: typeof fetch;
}

/** §8.4. Throws GatewayError with a code of §8.5. */
export function signIn(
  context: HarkContext,
  request: { access: AccessLevel; target?: string; code?: string },
): Promise<{ access: AccessLevel; expiresAt: string }>;

/** The checks `hark doctor` prints today, as data. */
export function runDoctor(context: HarkContext): Promise<{
  ok: boolean;
  checks: Array<{ id: string; level: "pass" | "warn" | "fail"; text: string }>;
}>;

export interface StartOptions {
  home?: string; // default harkHome(env)
  env?: NodeJS.ProcessEnv;
  host: "app" | "cli";
  sealer?: Sealer;
  webRoot?: string;
  /** The CLI needs its port and fails without it. The app keeps running: its own window does not use the port. */
  requireListen: boolean;
}

export interface RunningGateway {
  gateway: Gateway;
  app: Hono; // what the scheme handler calls
  listen(): { address: string; ok: boolean; error: "in_use" | "denied" | "unavailable" | null };
  relisten(address: string): Promise<void>;
  /** Ends the call, flushes state, closes the listener, releases the lock. */
  stop(): Promise<void>;
}

/** Throws GatewayBlockedError: { reason: "other_gateway", other } or { reason: "invalid_file", file, message }. */
export function startGateway(options: StartOptions): Promise<RunningGateway>;
```

`startGateway` is §7.3 in code: it loads the config, takes the lock, probes for an older gateway, builds the `Gateway` and the app, listens, and calls `gateway.start()`. `commandServe` becomes a call to it with `host: "cli"` and `requireListen: true`.

#### 5.1.2 Admin routes

All under `/v1/admin`, JSON in and out, errors as `{ error: { code, message } }` like the rest of the API. Any route that stores a secret answers `500 keychain_failed` ("Hark couldn't save to the system keychain.") when the sealer throws.

| Route                                       | Request → Response                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /status`                               | → `AdminStatus` (below). Cheap: reads files and cached probes. T3 targets are re-located at most every 2 seconds.                                                                                                                                                                                                  |
| `POST /t3/sign-in`                          | `{ access, target?, code? }` → `200 { access, expiresAt }`. Without `code`: the local route of §8.4. With `code`: that code is used instead of asking `t3`. Errors: §8.5.                                                                                                                                          |
| `POST /t3/sign-out`                         | → 204. Revokes the token at T3 Code, then forgets the grant.                                                                                                                                                                                                                                                       |
| `PUT /openai-key`                           | `{ key, force? }` → `200 { hint }`. Checks the key with `GET {live.baseUrl}/models/{live.model}`: 401 → `openai_key_rejected`; another failure status → `openai_model_unavailable`; unreachable → `network`. `force: true` stores without the check.                                                               |
| `DELETE /openai-key`                        | → 204.                                                                                                                                                                                                                                                                                                             |
| `POST /credentials/adopt`                   | → 204. Moves the CLI's copy of the secrets into the vault (§7.4).                                                                                                                                                                                                                                                  |
| `DELETE /credentials/cli-copy`              | → 204. Removes the plaintext secrets from `credentials.json`.                                                                                                                                                                                                                                                      |
| `POST /pairing-codes`                       | → `201 { code, expiresAt, url, qrSvg }`. `409 no_public_url` when `publicUrl` is unset. `qrSvg` comes from the `qrcode` package the gateway already has.                                                                                                                                                           |
| `GET /devices`                              | → `{ devices: [{ id, name, createdAt, lastSeenAt }] }`.                                                                                                                                                                                                                                                            |
| `DELETE /devices/:id`                       | → 204, or 404.                                                                                                                                                                                                                                                                                                     |
| `GET /config`, `PATCH /config`              | The keys Settings edits: `announce`, `history`, `limits`, `listen`, `publicUrl`, `t3Home`, `t3Target`. `PATCH` merges into the existing file (keys it does not edit are kept), validates the result with `ConfigSchema`, writes `config.json`, calls `gateway.setConfig`, and listens again when `listen` changed. |
| `GET /remote`                               | → `RemoteStatus` (§10).                                                                                                                                                                                                                                                                                            |
| `POST /remote/tailscale`                    | Turns Serve on (§10) → `RemoteStatus`.                                                                                                                                                                                                                                                                             |
| `DELETE /remote/tailscale`                  | Turns that Serve entry off → `RemoteStatus`.                                                                                                                                                                                                                                                                       |
| `POST /listen/retry`, `GET /t3/wsl-distros` | Added in the build (§0.4): listen again on the configured address; the distros `wsl.exe --list --verbose` reports.                                                                                                                                                                                                 |
| `POST /doctor`                              | → `{ ok, checks: [{ id, level: "pass" \| "warn" \| "fail", text }] }`, the checks `hark doctor` prints.                                                                                                                                                                                                            |

```ts
export interface AdminStatus {
  version: string;
  home: string;
  listen: { address: string; ok: boolean; error: "in_use" | "denied" | "unavailable" | null };
  t3: {
    targets: Array<{
      id: string; // "native", "wsl:Ubuntu", "wsl:default"
      kind: "native" | "wsl";
      label: string; // "This computer", "WSL (Ubuntu)"
      running: boolean;
      serverVersion: string | null;
      supported: boolean; // the numeric x.y.z of serverVersion is at least 0.1.13
      selfSignIn: boolean; // a t3 command was found for it
    }>;
    selected: string | null;
    installed: boolean; // the T3 home folder exists
    signedIn: boolean;
    access: string | null;
    expiresAt: string | null;
    renews: boolean; // §8.4 can renew without the user
  };
  /** source: "app" = the vault; "file" = credentials.json (no sealer); "env" = OPENAI_API_KEY. hint: "sk-…a1b2". */
  openai: { configured: boolean; source: "app" | "file" | "env" | null; hint: string | null };
  secrets: {
    store: "keychain" | "file";
    unreadable: Array<"openaiApiKey" | "t3">;
    cliCopy: { openaiApiKey: boolean; t3: boolean };
  };
  phone: { publicUrl: string | null; devices: number };
}
```

The gateway is ready for a call when `t3.signedIn && openai.configured`.

### 5.2 `packages/core`

| File               | Change                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `wire.ts`          | `GatewaySnapshot.host: "app" \| "cli"`. The `notice` event gains an optional `code`. The admin types above. New error codes: `gateway_down`, `keychain_failed`, `no_public_url`, the `t3_*` codes of §8.5, `openai_key_rejected`, `openai_model_unavailable`, the `tailscale_*` codes of §10.                                                                                        |
| `admin.ts` (new)   | `HarkAdmin`: one method per admin route, built on `HarkApi`'s request function. Exported from `index.ts`.                                                                                                                                                                                                                                                                            |
| `desktop.ts` (new) | The `DesktopBridge` type of §6.3. Types only, so the web app and the preload script agree.                                                                                                                                                                                                                                                                                           |
| `api.ts`           | `describeError(error, audience = "cli")` and `describeNotice(code, audience, fallbackText)`, with `type Audience = "cli" \| "app" \| "app-remote"`. The table below.                                                                                                                                                                                                                 |
| `call.ts`          | Keep the sender that `addTrack` returns. When the microphone track ends, call `rtc.getUserMedia()` once and `sender.replaceTrack(track)`; on failure emit the new call event `{ type: "notice", code: "microphone_lost" }`. `TrackLike` gains an optional `addEventListener`; where a platform lacks it, or `replaceTrack`, nothing changes.                                         |
| `react.ts`         | `useGateway` and `useCall` take the audience and pass it to `describeError`, `describeNotice` and `CLOSE_MESSAGES`. `useGateway` words a coded notice with `describeNotice` and shows an uncoded one as sent. With audience `"app"` it does not raise the "not signed in" and "no OpenAI key" notices: the app shows setup instead. `useCall` turns `microphone_lost` into a notice. |

**Audience.** Who reads a message decides what the fix is called:

- `"cli"`: the gateway runs under `hark serve`. Today's texts, unchanged.
- `"app"`: the app's own window (`window.harkDesktop` exists).
- `"app-remote"`: a phone or browser paired with a gateway that runs in the app (`snapshot.host === "app"`, no `window.harkDesktop`).

The gateway cannot know who reads a notice it broadcasts, so it sends a `code` with it, and a text for clients that do not know the code: the `"cli"` text under `hark serve`, the `"app-remote"` text in the app.

| Code, or where the text is today        | `"cli"` (today)                                                            | `"app"`                                                                  | `"app-remote"`                                                                |
| --------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `t3_auth_expired` (error and notice)    | "…sign-in expired. Run `hark login` on the host."                          | "Hark's connection to T3 Code ended. Reconnect in Settings."             | "Hark's connection to T3 Code ended. Open Hark on the computer to reconnect." |
| `t3_expiring` (notice)                  | "…sign-in expires in N days. Run `hark login`…", only while renewal is off | Not sent while renewal is on.                                            | Not sent while renewal is on.                                                 |
| `t3_renewal_failed` (notice, new)       | Today's `t3_expiring` text                                                 | "Hark could not renew its connection to T3 Code. Reconnect in Settings." | "Hark could not renew its connection to T3 Code. Open Hark on the computer."  |
| `openai_auth`                           | "OpenAI rejected the API key… Run `hark login`…"                           | "OpenAI rejected the API key. Enter a working key in Settings."          | "OpenAI rejected the API key. Enter a working key in Hark on the computer."   |
| `t3_unreachable`                        | "T3 Code isn't reachable from the gateway…"                                | "T3 Code isn't running. Open it to make calls."                          | "T3 Code isn't running on the computer."                                      |
| `network`                               | "Can't reach the Hark gateway. Check that `hark serve` is running…"        | Cannot happen: the window has no network hop.                            | "Can't reach Hark on the computer. Check that Hark is open there."            |
| `unauthorized`                          | "…Pair it again with a code from `hark pair`."                             | Cannot happen.                                                           | "This device is no longer paired. Pair it again from Hark on the computer."   |
| `useGateway`: not signed in             | "The gateway isn't signed in to T3 Code. Run `hark login` on the host."    | Not raised (setup).                                                      | "Hark isn't connected to T3 Code. Finish setting up Hark on the computer."    |
| `useGateway`: no key                    | "The gateway has no OpenAI API key…"                                       | Not raised (setup).                                                      | "Hark has no OpenAI key yet. Finish setting up Hark on the computer."         |
| `CLOSE_MESSAGES.t3_auth_expired`        | "T3 Code sign-in expired. Run `hark login` on the host."                   | As `t3_auth_expired`.                                                    | As `t3_auth_expired`.                                                         |
| `CLOSE_MESSAGES.configuration_rejected` | "OpenAI rejected the call setup. See the gateway log."                     | "OpenAI rejected the call setup. See the log (Settings → About)."        | "OpenAI rejected the call setup. See the log in Hark on the computer."        |

### 5.3 `apps/web`

The same build serves browsers, phones and the app. Desktop code paths run only when `window.harkDesktop` exists.

| File                                    | Change                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/desktop.ts` (new)              | `export const desktop: DesktopBridge \| null`. Sets `data-desktop="darwin"` or `"win32"` on `<html>` for the title-bar CSS (§11.2).                                                                                                                                                                                                                |
| `src/App.tsx`                           | With `desktop`: render `<DesktopApp />`. Otherwise today's pairing gate, unchanged.                                                                                                                                                                                                                                                                |
| `src/desktop/DesktopApp.tsx` (new)      | Boot gate (§11.6), then setup (§11.1) or `<Workspace>` with `new HarkApi({ baseUrl: location.origin })` and no token. Listens to `desktop.ui.onNavigate` to open Settings or the pairing sheet from the tray. Refetches `AdminStatus` after every admin call, when the window gains focus, and every 2 seconds while a waiting state is on screen. |
| `src/desktop/Setup.tsx` (new)           | The first-run steps, driven by `AdminStatus`.                                                                                                                                                                                                                                                                                                      |
| `src/desktop/Settings.tsx` (new)        | The Settings sheet (§11.5).                                                                                                                                                                                                                                                                                                                        |
| `src/desktop/PairPhone.tsx` (new)       | The pairing sheet (§10).                                                                                                                                                                                                                                                                                                                           |
| `src/components/AudioDevices.tsx` (new) | Microphone and speaker pickers with a level meter. Used by setup and Settings. Works in any Chromium; the speaker picker hides where `setSinkId` is missing.                                                                                                                                                                                       |
| `Workspace` in `src/App.tsx`            | Optional `desktop` prop: the header gets **Pair a phone** and **Settings** buttons and becomes the window's drag region; the footer drops "Unpair this device"; `onUnauthorized` is a no-op.                                                                                                                                                       |
| `src/hooks/useCall.ts`                  | `useBrowserCall`, in the app: no screen wake lock; report `{ phase, muted }` through `desktop.call.report` on every change and every 2 seconds during a call; run `start`, `hangUp` and `toggleMute` on `desktop.call.onCommand`. A `start` command while a call is open is ignored.                                                               |
| `src/lib/rtc.ts`                        | `createBrowserRtc(prefs)` replaces the constant: `getUserMedia` adds `deviceId: { exact }` when a microphone is chosen and falls back to the default when that device is gone; `playRemote` calls `setSinkId` when a speaker is chosen. Preferences live in `localStorage` (`hark.audio`).                                                         |
| `scripts/icons.mjs`                     | Also writes the desktop icons and tray images into `apps/desktop/build/` (§12.1).                                                                                                                                                                                                                                                                  |

### 5.4 The `hark` command afterwards

| Command                          | With the app installed                                                                                                                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hark pair`, `devices`, `revoke` | Unchanged. They edit `credentials.json`, which the app's gateway re-reads when it changes.                                                                                                                                     |
| `hark serve`                     | Takes the lock. If the app holds it: `The Hark app is already running the gateway for <home> (pid N). Quit Hark first.` Exit 1.                                                                                                |
| `hark login`                     | If `vault.json` holds a T3 sign-in: explains that the app keeps the sign-in, and exits 1. `--force` stores a separate, unencrypted sign-in for the CLI in `credentials.json`; the app ignores it while its own is good (§7.4). |
| `hark doctor`                    | When `vault.json` exists, the key and sign-in lines read `! kept by the Hark app (not readable from the command line)`, the checks that need them are skipped, and a line says whether the app's gateway is running.           |

`hark serve` also gains what the app gains from shared code: the pid check, live origin, Windows `t3.cmd`, and renewal.

### 5.5 `apps/mobile`

No change beyond receiving `host` in the snapshot and passing it to `describeError`.

---

## 6. `apps/desktop`

```text
apps/desktop/
  package.json              @hark/desktop, private, "type": "module", "main": "dist/main.mjs"
  tsdown.config.ts          main → dist/main.mjs (ESM), preload → dist/preload.cjs (CommonJS)
  electron-builder.config.ts
  scripts/copy-web.mjs      apps/web/dist → dist/web
  build/                    icon-mac.png, icon-win.png, tray/*.png, entitlements.mac.plist
  src/
    main.ts                 the order of §4.3
    boot.ts                 start, blocked, retry, replace another gateway, stop
    protocol.ts             scheme registration and the handler
    window.ts               the window, hide on close, bounds, navigation, permissions
    ipc.ts                  bridge handlers, sender check
    tray.ts                 icon and menu from state
    shortcuts.ts            global shortcuts
    prefs.ts                desktop.json
    sealer.ts               safeStorage
    updates.ts              electron-updater
    power.ts                no system sleep during a call
    selftest.ts             --self-test
    preload.ts              contextBridge
  test/                     Vitest: pure modules only (menu model, prefs, request mapping)
  e2e/                      playwright-core
```

About 900 lines. Both bundles set `deps.alwaysBundle` to everything and `deps.neverBundle` to `electron`. The repo's `erasableSyntaxOnly` applies.

### 6.1 Scheme handler

```ts
export const SCHEME = "hark-app";
export const ORIGIN = "hark-app://app";

/** Synchronously, before `ready`. */
export function registerScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

/** After `ready`. `current` returns the running gateway's app, or the static app while blocked. */
export function handleScheme(current: () => { fetch: Hono["fetch"] }): void {
  protocol.handle(SCHEME, (request) => {
    const url = new URL(request.url);
    if (url.host !== "app") return new Response(null, { status: 404 });
    const headers = new Headers(request.headers);
    for (const name of ["origin", "authorization", "x-forwarded-host", "x-forwarded-for"])
      headers.delete(name);
    const init: RequestInit & { duplex?: "half" } = { method: request.method, headers };
    if (request.method !== "GET" && request.method !== "HEAD") {
      init.body = request.body;
      init.duplex = "half";
    }
    return current().fetch(new Request(`http://app${url.pathname}${url.search}`, init), {
      trusted: true,
    });
  });
}
```

This is the spike's handler (V) without its stand-in token. The web root is `join(app.getAppPath(), "dist", "web")`, inside `app.asar` when packaged (V).

### 6.2 Window

- `BrowserWindow`: 440 × 720, minimum 360 × 520, `show: false` until `ready-to-show`, background `#fcfcfc` or `#000000` from `nativeTheme`. Bounds are saved to `desktop.json` and restored only when they still intersect a display.
- `webPreferences`: `preload`, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `backgroundThrottling: false`, `autoplayPolicy: "no-user-gesture-required"` (a call started from the tray has no click in the page), `spellcheck: false`, `devTools: !app.isPackaged`.
- Title bar: macOS `titleBarStyle: "hiddenInset"`; Windows `titleBarStyle: "hidden"` with `titleBarOverlay` coloured from the theme and updated on `nativeTheme` change. The web header is the drag region (§11.2).
- `close` is cancelled and the window hidden unless the app is quitting. The first time, a system notification says "Hark keeps running in the menu bar" (macOS) or "…in the system tray" (Windows).
- Permissions, on the default session: the request and check handlers allow `media` for audio only, `speaker-selection` and `clipboard-sanitized-write`, and only for `hark-app://app`; everything else is denied.
- macOS application menu: Hark (About, Settings… `Cmd+,`, Check for Updates…, Hide, Quit), Edit (the standard role, needed for paste in text fields), Window. Windows has no menu bar.

### 6.3 Bridge

`window.harkDesktop`, exposed by the preload script with `contextBridge`. Everything else goes over HTTP.

```ts
export interface DesktopBridge {
  platform: "darwin" | "win32";
  appVersion: string;
  boot: {
    get(): Promise<BootState>;
    retry(): Promise<BootState>;
    /** Stops the other gateway when `canStop` is true, then retries. */
    replaceOther(): Promise<BootState>;
  };
  call: {
    report(state: { phase: CallPhase | "idle"; muted: boolean }): void;
    onCommand(listener: (command: "start" | "hang-up" | "toggle-mute") => void): () => void;
  };
  ui: { onNavigate(listener: (view: "main" | "settings" | "pair-phone") => void): () => void };
  microphone: {
    status(): Promise<"granted" | "denied" | "not-determined" | "restricted" | "unknown">;
    /** macOS: shows the system prompt if it was never answered; it cannot be shown twice. Windows: returns the status. */
    request(): Promise<"granted" | "denied" | "not-determined" | "restricted" | "unknown">;
    openSystemSettings(): Promise<void>;
  };
  prefs: { get(): Promise<DesktopPrefs>; set(patch: Partial<DesktopPrefs>): Promise<DesktopPrefs> };
  updates: {
    get(): Promise<UpdateState>;
    check(): Promise<UpdateState>;
    /** Quits and installs. Refused while a call is open. */
    install(): Promise<void>;
    onChange(listener: (state: UpdateState) => void): () => void;
  };
  app: {
    relaunch(): Promise<void>;
    showLog(): Promise<void>; // reveals hark.log
    openConfigFile(): Promise<void>; // creates config.json as {} if missing, then opens it
  };
}

export type BootState =
  | { state: "running" }
  | {
      state: "blocked";
      reason: "other_gateway";
      other: { pid: number | null; host: "app" | "cli" | null; version: string | null };
      canStop: boolean;
      /** What `replaceOther` would run, shown to the user first. */
      stopCommand: string | null;
    }
  | { state: "blocked"; reason: "invalid_file"; file: string; message: string }
  | { state: "blocked"; reason: "crashed"; message: string };

export interface DesktopPrefs {
  /** Set by the Finish screen. Until then every setup step is shown, the microphone step included. */
  setupCompleted: boolean;
  launchAtLogin: boolean;
  shortcuts: { call: string | null; mute: string | null }; // Electron accelerators
  /** Whether each accelerator is currently registered; false means another app holds it. */
  shortcutsActive: { call: boolean; mute: boolean };
}

export type UpdateState =
  | { status: "off" } // not packaged, or a test run
  | { status: "idle" | "checking"; checkedAt: string | null }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string }
  | { status: "error"; message: string; checkedAt: string | null };
```

### 6.4 Tray state

The main process derives one state and renders the icon and menu from it (§11.3):

```ts
type TrayState =
  | { kind: "blocked" }
  | { kind: "setup" } // not signed in, or no key
  | { kind: "idle"; t3Running: boolean; waiting: number } // waiting: inbox length
  | { kind: "call"; phase: string; muted: boolean; since: number };
```

Sources, all in-process: `boot` for `blocked`; `gateway.snapshot()` for `setup` (`environment.signedIn`, `voiceConfigured`); the located target for `t3Running`, re-read every 5 seconds while idle; the gateway hub's `call` and `inbox` events; `call.report` for `phase` and `muted`. **Hang up** from the tray calls `gateway.endCall(callId)` directly, so it works with a stuck page. **Call** and **Mute** go to the page as commands. If the page has not reported for 5 seconds during a call, the tray falls back to the hub's state.

### 6.5 Preferences, logging, self-test

- `~/.hark/desktop.json` (mode 600): `{ version: 1, setupCompleted, launchAtLogin, showInDock, shortcuts, window, closeNoticeShown }`. With `showInDock` (macOS, on by default), Hark is in the Dock while its window is open or minimized; without it, or once the window is closed, only in the menu bar. Start at login is `app.setLoginItemSettings({ openAtLogin, args: ["--hidden"] })`. `args` is honoured on Windows only, so a launch counts as hidden when `--hidden` is present or, on macOS, when `getLoginItemSettings().wasOpenedAtLogin` is true (S: Electron 45's typings; if a macOS version does not report it, the window simply shows at login; step 7 checks).
- Log lines go to `~/.hark/hark.log` through `log.setSink`. When the file passes 1 MB it is renamed to `hark.log.1`, replacing the previous one. A packaged Windows app may have no stdout or stderr: nothing writes to them, and both get a no-op `error` listener (T3 Code does the same in `app/stdioErrors.ts`).
- `Hark --self-test` boots the gateway on a temporary home and a free port, loads the page in a hidden window, and runs the spike's checks: `/v1/state` through the scheme, the first three stream events, and a loopback WebRTC call on the fake device. It prints one JSON object and exits 0 or 1. It turns on Chromium's fake-device switches for that run only. CI runs it against the packaged app, which Playwright cannot drive once the inspect fuse is off. `HARK_E2E=1` turns the same switches on for the Playwright tests and is ignored when `app.isPackaged`.

---

## 7. State, coexistence, secrets

### 7.1 Files

| Path                                                   | Owner                    | Holds                                                                                          |
| ------------------------------------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------- |
| `~/.hark/config.json`                                  | CLI and app              | SPEC.md §5.2, plus `t3Home`, `t3Target`, `t3AutoRenew`.                                        |
| `~/.hark/credentials.json`                             | CLI and app              | Devices, pairing codes. The CLI's own copy of the two secrets, if any.                         |
| `~/.hark/vault.json` (new, 600)                        | App                      | The app's two secrets, sealed (§7.4).                                                          |
| `~/.hark/state.json`                                   | Whoever runs the gateway | SPEC.md §5.6.                                                                                  |
| `~/.hark/gateway.lock` (new, 600)                      | Whoever runs the gateway | §7.2.                                                                                          |
| `~/.hark/desktop.json` (new, 600)                      | App                      | §6.5.                                                                                          |
| `~/.hark/remote.json` (optional, 600)                  | App                      | `{ origin, code }`: this app is the window of another computer's gateway (below).              |
| `~/.hark/hark.log`                                     | Whoever runs the gateway | Log.                                                                                           |
| `~/Library/Application Support/Hark`, `%APPDATA%\Hark` | Electron                 | Chromium profile. On Windows also `Local State`, which holds the key `safeStorage` seals with. |

With `remote.json`, the app runs no gateway of its own. It serves its page and forwards `state`, `events`, `inbox`, `turns` and `calls` to `origin`, which must be HTTPS, as a paired device. Redirects are refused and every other route answers 404, the admin routes included. The pairing code is used once; the token replaces it, sealed by the keychain and tied to the origin. T3 Code, OpenAI and paired devices are managed on the host.

`~` is `os.homedir()`, so `%USERPROFILE%\.hark` on Windows. `HARK_HOME` moves the folder, as today. When `HARK_HOME` is set, the app also moves Electron's user-data folder to `<HARK_HOME>/desktop-profile`, before taking the single-instance lock. A second instance with its own home (tests, a spike, a second profile) then never collides with the real one.

### 7.2 The gateway lock

`gateway.lock` is `{ pid, host, version, listen, instance, startedAt }`, created whole (written beside it, then hard-linked into place, so a second starter never reads it half-written). A stale lock is removed only if it is still the one that was judged stale. The holder touches its modification time every 5 seconds and removes it on stop.

To acquire: if the file exists, read it. It is **held** when its `pid` is alive (`process.kill(pid, 0)` succeeds or fails with `EPERM`) and its modification time is under 20 seconds old. If the pid is alive but the file is older, wait 6 seconds and look again: a holder waking from sleep refreshes it, a reused pid does not. Otherwise the lock is stale: remove it and try once more. A lock whose `pid` is the caller's own is the caller's (a gateway restarted in place).

`instance` is a random id that `GET /v1/health` also returns. It answers "is the gateway at this address me?" for the phone-address check of §10.

### 7.3 Boot

| Step | Check                                                                                                                                                                                                                                                                            | Result when it fails                                                                                                                 |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1    | `loadConfig`, then a first read of `credentials.json` and `vault.json`                                                                                                                                                                                                           | `blocked: invalid_file` with the file and the validation message.                                                                    |
| 2    | Acquire the lock                                                                                                                                                                                                                                                                 | `blocked: other_gateway` with the holder's `pid`, `host`, `version`.                                                                 |
| 3    | `GET http://<listen>/v1/health`, 800 ms. An answer `{ ok: true, version }` with no `instance` is a 0.1.0 gateway, which takes no lock. It is assumed to serve this folder. An answer with an `instance` is a newer gateway on another folder: a port clash only, left to step 4. | Release the lock. `blocked: other_gateway` with `pid: null` and the reported version.                                                |
| 4    | Create the `Gateway` and the app, listen on `config.listen`                                                                                                                                                                                                                      | The app keeps going. `listen().error` is `in_use` or `denied`; Settings → Phone shows it (§11.6). The window does not need the port. |
| 5    | `gateway.start()`                                                                                                                                                                                                                                                                |                                                                                                                                      |

While blocked, the scheme handler serves `createStaticApp`, so the page loads and shows the blocked screen.

`canStop` and `stopCommand` for `other_gateway`. The first matching row applies; the LaunchAgent comes first because launchd would restart a process that is only killed:

| The other gateway                                                                           | `canStop` | `replaceOther` runs                                                                                                                |
| ------------------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| macOS, and `launchctl print gui/<uid>/dev.hark.gateway` succeeds (the README's LaunchAgent) | yes       | `launchctl bootout gui/<uid>/dev.hark.gateway`, then `launchctl disable gui/<uid>/dev.hark.gateway`. The plist file is left alone. |
| A lock with a pid, anything else                                                            | yes       | `process.kill(pid, "SIGTERM")`.                                                                                                    |
| No pid (a 0.1.0 `hark serve` started some other way)                                        | no        | Nothing. The screen says to stop it where it was started, and offers **Try again**.                                                |

After either command `replaceOther` waits up to 5 seconds for the lock to clear and the port to stop answering, then runs the boot steps again. After a replacement the app's gateway has the same folder and the same port: paired phones, the Tailscale mapping, history and cursors carry over with nothing to redo.

### 7.4 Secrets

```ts
export interface Sealer {
  /** Text that is safe to store in JSON. */
  seal(plain: string): string;
  /** `null` when the value cannot be opened: keychain entry gone, another user, another machine. */
  open(sealed: string): string | null;
}
```

The app's sealer is `safeStorage.encryptString(…).toString("base64")` and `decryptString`, with any throw mapped to `null`. It exists only when `app.isPackaged && safeStorage.isEncryptionAvailable()`. Development runs and `--self-test` have no sealer, so they never touch the keychain; the end-to-end tests use a reversible fake sealer instead (built: §0.4).

`vault.json`:

```jsonc
{
  "version": 1,
  "openaiApiKey": "<sealed>", // or null
  "t3": {
    "origin": "…",
    "expiresAt": "…",
    "clientId": "…",
    "access": "auto",
    "accessToken": "<sealed>",
  }, // or null
}
```

`CredentialStore` with a sealer:

| Call             | Behaviour                                                                                                                                                                  |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read()`         | `devices` and `pairing` from `credentials.json`. `openaiApiKey` and `t3` from the vault; `null` when absent or unreadable. The secrets in `credentials.json` are not used. |
| `update(change)` | Writes the secrets to the vault and `devices`/`pairing` to `credentials.json`. The secret fields already in `credentials.json` are written back exactly as they were.      |
| `cliCopy()`      | The raw `openaiApiKey` and `t3` of `credentials.json`.                                                                                                                     |
| `adoptCliCopy()` | For each secret the vault lacks: seal the CLI's copy into the vault, then set that field to `null` in `credentials.json`.                                                  |
| `clearCliCopy()` | Sets both fields to `null` in `credentials.json`.                                                                                                                          |
| `unreadable()`   | The vault entries that exist and do not open. They are kept, not overwritten, until the user enters the value again.                                                       |

Without a sealer the class behaves exactly as today, and `AdminStatus.secrets.store` is `"file"`. Both files keep the mtime cache and the atomic write.

Why a separate file and not new fields in `credentials.json`: the 0.1.0 CLI parses that file with a Zod object and writes back only the keys it knows, so its next `hark pair` would erase anything added there.

**What each store protects against**

| Store                       | Another user, or the disk read elsewhere                | Another program running as the same user                                                                         |
| --------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `credentials.json`, macOS   | Mode 600                                                | Nothing.                                                                                                         |
| `credentials.json`, Windows | The profile folder's permissions (mode bits do nothing) | Nothing.                                                                                                         |
| Vault, macOS                | Sealed with a key in the login keychain                 | The keychain entry is tied to the signed app. Others get a system prompt. Depends on D12 and the fuses of §12.2. |
| Vault, Windows              | Sealed with DPAPI for the Windows account               | Little: the same account can ask DPAPI. It stops a plain read of the file.                                       |

The T3 token gains nothing from sealing on either platform, because any local program can mint its own with `t3`. It is sealed anyway so there is one rule. The OpenAI key is what D6 protects.

**The OpenAI key and the environment.** The CLI prefers `OPENAI_API_KEY` over the stored key. The app passes `preferStoredKey: true`: a key saved in the app wins, and the variable is used only when none is saved. `AdminStatus.openai.source` says which, and the UI shows "Using OPENAI_API_KEY from this computer's environment" in the `env` case.

**Migration from a CLI install.** On first run, when the vault has no value for a secret and `credentials.json` has one, the first screen offers the existing setup (§11.1). **Use this setup** calls `adoptCliCopy()`: the secrets move into the vault and leave `credentials.json`. Devices, pairing, `config.json` and `state.json` are already shared and need nothing. From then on `hark doctor` and `hark login` answer as in §5.4.

**A CLI copy that appears later** (`hark login --force`): when the vault already has that secret, the app ignores the copy and Settings shows "The command line has its own sign-in, stored unencrypted" with **Remove**. When the vault lacks it, Settings offers **Use it**.

**Unreadable vault** (the keychain entry was deleted, or on Windows the user-data folder was): the app treats that secret as missing, says so in a notice ("Hark could not read its saved OpenAI key from the system keychain. Enter it again."), and setup reopens on that step.

---

## 8. T3 Code: find it, sign in

### 8.1 Locate

```ts
export interface T3Target {
  id: string; // "native" | `wsl:${distro ?? "default"}`
  kind: "native" | "wsl";
  label: string;
  home: string; // the T3 home as that side sees it
  origin: string | null; // null when not running
  running: boolean;
  serverVersion: string | null;
  cli: T3Cli | null;
}

export type T3Cli =
  | { via: "exec"; file: string } // a script or binary run directly
  | { via: "cmd"; file: string } // a Windows .cmd or .bat, run through cmd.exe
  | { via: "wsl"; distro: string | null; file: string; home: string };

export type Run = (
  file: string,
  args: string[],
  options: { input?: string; timeoutMs: number; env?: NodeJS.ProcessEnv; verbatim?: boolean },
) => Promise<{ code: number; stdout: string; stderr: string }>;

export function locateT3(options: {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  config: Pick<Config, "t3Home" | "t3Target">;
  run: Run;
}): Promise<T3Target[]>;
```

The T3 home is `config.t3Home ?? env.T3CODE_HOME ?? join(homedir(), ".t3")`. A GUI app does not inherit a shell's variables, hence the config key.

The default `Run` wraps `child_process.spawn` with no shell, `windowsHide: true`, the given stdin text, a timeout that kills the child, and a 1 MB cap on each output. `verbatim` maps to `windowsVerbatimArguments`. Tests pass a fake.

A **native** target always exists in the list. It is `running` when `<home>/userdata/server-runtime.json` parses, its `pid` is alive, and `GET <origin>/.well-known/oauth-protected-resource/mcp` answers 200 with `resource_name: "T3 Code"` within 1.5 seconds. Only then is `origin` set. This is the check 0.1.0 lacks (§2.1).

The gateway resolves its T3 origin in this order: `config.t3Origin`; for a sign-in made on this computer, the origin of the selected running target; the origin stored with the grant. A sign-in was made on this computer when its origin is a loopback address or `config.t3Target` is set (WSL); one made at another computer's address (`hark login --origin`) keeps that address whatever runs here. The selected target is `config.t3Target`, or the native one when it runs, or the only running one. The result is cached for 30 seconds and dropped on any `T3UnreachableError`.

### 8.2 The `t3` command, macOS and Windows

The first existing file wins:

| Order | macOS (and Linux)                                                     | Windows                                       | Source                                                   |
| ----- | --------------------------------------------------------------------- | --------------------------------------------- | -------------------------------------------------------- |
| 1     | `env.T3CODE_CLI_PATH`                                                 | `env.T3CODE_CLI_PATH`                         | Set by T3 Code for its own children                      |
| 2     | `<home>/bin/t3`                                                       | `<home>\bin\t3.cmd`                           | The desktop app's launcher (V on macOS, S on Windows)    |
| 3     | `~/.local/bin/t3`, then `~/bin/t3`                                    | `%USERPROFILE%\.local\bin\t3.cmd`             | The standalone installer, and the desktop app's link (S) |
| 4     | `t3` in each `PATH` entry, then `/opt/homebrew/bin`, `/usr/local/bin` | `t3.cmd`, then `t3.exe`, in each `PATH` entry | An npm or manual install                                 |

A file ending in `.cmd` or `.bat` is `via: "cmd"`; anything else is `via: "exec"`.

Running it, with `T3CODE_HOME=<home>` in the environment and a 30-second timeout:

- `exec`: `execFile(file, ["auth", "pairing", "create", "--ttl", "5m", "--label", "Hark", "--json"])`, as today.
- `cmd`: Node refuses to spawn `.cmd` files without a shell and fails with `EINVAL` (A: Node's documentation; step 3 confirms on a Windows runner), so run the command interpreter explicitly:

  ```ts
  execFile(
    env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe",
    ["/d", "/s", "/c", `""${file}" auth pairing create --ttl 5m --label Hark --json"`],
    {
      windowsVerbatimArguments: true,
      windowsHide: true,
      timeout: 30_000,
      env: { ...env, T3CODE_HOME: home },
    },
  );
  ```

  A `file` containing any of `" % ^ & | < > !` or a control character is not run; the target is reported with `cli: null`. The arguments are constants.

The output is the JSON `{ id, credential }` that `local-t3.ts` already reads. `t3 auth pairing revoke <id>` withdraws an unused code, through the same runner.

T3 Code's Windows launcher sets a marker that makes `t3` reopen the console for input. That only happens when stdout is a console, so it does not apply to a piped child (S: `apps/server/src/cli/consoleStdin.ts`).

### 8.3 WSL (Windows only)

T3 Code's desktop app can run its server inside a WSL distro. The server, its T3 home and its `t3` executable are then Linux-side, and nothing on the Windows side can mint a code for it.

**When Hark looks at WSL.** Only when asked, because probing a stopped distro starts it:

- `<home>\userdata\desktop-settings.json` has `wslBackendEnabled: true` (or the older `wslMode: "wsl"`). The distro is its `wslDistro`, or the default distro when that is null.
- Or `config.t3Target` is `wsl:<name>` because the user chose it in setup.

With `wslOnly: true` there is no Windows server, and the WSL target is the only one that can run. Without it there are two environments, and setup asks which one voice controls (§11.1).

**Probe.** `wsl.exe [-d <distro>] -- bash -l -s`, the script on stdin, 30-second timeout (T3 Code's allowance for a distro that has to boot). A login shell, so a `T3CODE_HOME` exported in the user's profile is seen. The distro name must match T3 Code's pattern `^(?!\.{1,2}$)[\w.-](?:[\w .-]*[\w.-])?$` before it is passed.

```sh
home="${T3CODE_HOME:-$HOME/.t3}"
record="$home/userdata/server-runtime.json"
printf 'home:%s\n' "$home"
[ -r "$record" ] && printf 'record:%s\n' "$(tr -d '\n' < "$record")"
pid="$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "$record" 2>/dev/null)"
if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
  printf 'alive:1\n'
  exe="$(readlink "/proc/$pid/exe" 2>/dev/null)"
  [ "${exe##*/}" = t3 ] && printf 'cli:%s\n' "$exe"
fi
for c in "$HOME/.local/bin/t3" "$(command -v t3 2>/dev/null)"; do
  [ -n "$c" ] && [ -x "$c" ] && printf 'cli:%s\n' "$c"
done
printf 'ip:%s\n' "$(hostname -I 2>/dev/null | cut -d' ' -f1)"
```

The first `cli:` line wins. T3 Code installs its WSL runtime as a single `t3` executable under `<home>/wsl-runtime/<id>/` and runs that as the server, so `/proc/<pid>/exe` is the `t3` that matches the running server (S).

**Origin.** Try `http://127.0.0.1:<port>`, then `http://<ip>:<port>`, with the same 1.5-second identity check as §8.1, and take the first that answers. T3 Code's own app prefers the distro's IP because Windows' loopback forwarding into WSL fails on some machines, and uses loopback under mirrored networking. The distro's IP changes when WSL restarts; the 30-second cache and the drop on failure cover that, and T3 Code's token does not depend on the address it was issued through (S).

**Sign-in code.** The same `wsl.exe … -- bash -l -s`, with this on stdin (values single-quoted, `'` escaped as `'\''`):

```sh
T3CODE_HOME='<home>' '<cli>' auth pairing create --ttl 5m --label Hark --json
```

**If any of it fails** (no `wsl.exe`, the distro does not start, no `t3` found), the target is listed with `selfSignIn: false` and setup falls back to a pasted code (§8.5). Nothing about WSL is required for the native target to work.

### 8.4 Sign-in and renewal

`signIn(context, { access, target?, code? })`:

1. Pick the target (`target`, else the selected one). Not running → `t3_not_running`. Version below 0.1.13 → `t3_too_old`. With `config.t3Origin` set to an address that is not the target's, the sign-in is made at that address and needs a `code` (`t3_cli_missing` without one); step 5 is skipped.
2. Without `code`: `createLocalSignInCode(target.cli)`. No `cli` → `t3_cli_missing`. The command fails → `t3_cli_failed` with the last line of its stderr.
3. `login({ origin: target.origin, pairingCode, access })`, unchanged. A refusal by T3 Code → `t3_refused` with T3 Code's message. On any failure, revoke the code that step 2 created.
4. Store the grant. If a previous grant existed, `revokeToken` it, so T3 Code's Sharing & access list does not fill with dead entries.
5. `config.t3Target` is set to the target's id, or to `null` for the native one.

The event streams pick up the new token by themselves, as they do today after `hark login`.

**Renewal.** At start and every 6 hours: when the grant has an `access` level, expires within 7 days or has expired, `config.t3AutoRenew` is true, `config.t3Origin` is unset, the sign-in was made on this computer (§8.1), and its target (`config.t3Target`, else the native one) is running with a `cli`, run steps 2–4 with the same level on that target and no other. On success nothing is shown. On failure the existing expiry warning is emitted with the wording of §5.2, and the next attempt is in 6 hours. This runs in `hark serve` too.

### 8.5 When the local route is not available

The setup step then shows a field for a sign-in code from T3 Code:

> In T3 Code, open **Settings → Sharing & access** and create a pairing code. Paste it here.

That path, and `t3 auth pairing create`, are the two sources T3 Code's own UI names (S: `AddEnvironmentDialog.tsx:705`). Check the exact button label against the installed T3 Code when writing the copy.

| Error code           | Shown as                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3_not_installed`   | "T3 Code isn't on this computer yet." Link to `t3.codes`. The step polls and continues by itself.                                                       |
| `t3_not_running`     | "Open T3 Code. This step continues by itself." Polls `GET /status` every 2 seconds.                                                                     |
| `t3_too_old`         | "T3 Code 0.1.9 is too old. Hark needs 0.1.13 or newer. Update T3 Code, then come back."                                                                 |
| `t3_cli_missing`     | The code field, with "Hark couldn't find T3 Code's `t3` command, so it needs a code this once."                                                         |
| `t3_cli_failed`      | The code field, with the command's last error line.                                                                                                     |
| `t3_wrong_code_kind` | "That is a Hark pairing code, for phones. This field needs a code from T3 Code." Raised when the input, normalized, is 8 characters of Hark's alphabet. |
| `t3_refused`         | T3 Code's own message: a wrong, expired or used code, or a level an organization's policy does not allow.                                               |

---

## 9. Microphone and audio

| Platform | What the app declares                                                                                                                                                                                   | What the user sees                                                                                                                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS    | `NSMicrophoneUsageDescription`: "Hark uses the microphone so you can talk to your T3 Code workspace." Hardened-runtime entitlement `com.apple.security.device.audio-input`, on the app and its helpers. | One system prompt, at the Microphone step of setup (`systemPreferences.askForMediaAccess("microphone")`). After a refusal the prompt never returns: the step opens System Settings → Privacy & Security → Microphone and offers **Restart Hark**. |
| Windows  | Nothing. A classic desktop app has no per-app prompt.                                                                                                                                                   | Nothing, unless Settings → Privacy & security → Microphone → "Let desktop apps access your microphone" is off. Then the step explains it and opens `ms-settings:privacy-microphone`.                                                              |

`systemPreferences.getMediaAccessStatus("microphone")` backs `microphone.status()` on both.

Without the entitlement the hardened runtime denies the microphone with no prompt at all (S: T3 Code's entitlement comment), which is why §12.2 supplies its own entitlements file.

**Devices.** The default microphone and speaker unless the user picks others in setup or Settings → Audio. The lists come from `enumerateDevices()` after permission is granted; the choice is stored by `deviceId` and label. At call start a chosen microphone that is missing falls back to the default, with a notice. The speaker uses `setSinkId` (present in Chromium; V) and falls back the same way.

**During a call.** If the microphone track ends (a headset unplugged), `@hark/core` reopens the default microphone once and swaps the track without renegotiating (§5.2). If that fails the call stays up with the notice "The microphone was disconnected. Plug it back in, or hang up." Echo cancellation, noise suppression and gain control stay on, as in the browser (V: the constraints are applied in Electron).

**Hidden window.** Capture and playback continue (V with the fake device). `powerSaveBlocker.start("prevent-app-suspension")` runs from call start to call end, so the machine does not idle to sleep mid-call. The display may still sleep.

---

## 10. Phones

**Pair a phone** (header button, tray item, Settings → Phone) opens a sheet:

1. No phone address yet → the address section below, first.
2. A QR code of `<publicUrl>/#pair=<code>`, the code as `ABCD-1234`, a 5-minute countdown, and **New code**. Under it: "Scan with the phone's camera to use Hark in its browser, or with the Hark mobile app." This is the only place the app shows a Hark code.
3. While open, the sheet polls `GET /v1/admin/devices` every 2 seconds. A new device closes the countdown and shows "Paired: Safari on iOS".

Settings → Phone lists paired devices with **Revoke**. The app's own window is not a device and is not listed.

**The phone address** (`publicUrl`). `remote.ts`:

```ts
export interface RemoteStatus {
  publicUrl: string | null;
  /** GET <publicUrl>/v1/health returned this gateway's instance id. */
  reachable: boolean | null;
  tailscale: {
    state: "missing" | "stopped" | "no_https" | "ready" | "serving";
    /** https://<name>:<port> that Serve gives or would give. */
    url: string | null;
    /** The command the app would run, shown before running it. */
    command: string | null;
  };
}
```

The Tailscale CLI is the first of: macOS `/Applications/Tailscale.app/Contents/MacOS/Tailscale` (it matches the running daemon; a Homebrew one can be older), `/opt/homebrew/bin/tailscale`, `/usr/local/bin/tailscale`; Windows `%ProgramFiles%\Tailscale\tailscale.exe`; then `PATH`. Read stdout only. Timeouts: 3.5 seconds for `status`, 10 for `serve` (T3 Code's values). `url` is `https://<Self.DNSName without its trailing dot>:<port>`. Targets are compared after mapping `localhost` to `127.0.0.1`. A `status` with no `CapMap` at all (an older CLI) counts as `ready`.

| State      | Detected by                                                                                        | The sheet shows                                                                                                                                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `serving`  | `serve status --json` has a `Web` entry whose `/` handler proxies to `http://<listen>`             | "Phones reach this computer at `https://…`." **Use this address** when `publicUrl` differs.                                                                                                                        |
| `ready`    | `status --json`: `BackendState` is `Running`, `Self.CapMap` has `https`, no entry for our listener | The command, and **Turn on phone access**. It runs `tailscale serve --bg --https=<port> http://<listen>` with the first of 8443…8450 absent from `serve status` `TCP`, then verifies and saves `publicUrl`.        |
| `no_https` | Running, `CapMap` present without `https`                                                          | "Turn on HTTPS certificates for your tailnet, then check again." Link to `https://login.tailscale.com/admin/dns`.                                                                                                  |
| `stopped`  | The CLI exists; not running or logged out                                                          | "Open Tailscale and sign in, then check again."                                                                                                                                                                    |
| `missing`  | No CLI                                                                                             | "A phone's browser only uses the microphone over HTTPS, so the phone needs an HTTPS address for this computer. Tailscale is the simplest way: install it here and on the phone." Link to `tailscale.com/download`. |

Under every state: "I have my own HTTPS address" with a field. Port 443 is never chosen: T3 Code's own Tailscale setup uses it.

Failures of `serve` map to `tailscale_permission_denied` ("Tailscale refused. Run this in a terminal with administrator rights:" and the command), `tailscale_not_logged_in`, `tailscale_failed` (generic, with nothing quoted from stderr, which can contain node names and keys; S: T3 Code's diagnostics). **Turn off** runs `tailscale serve --https=<port> off`.

After a `publicUrl` is saved, `reachable` is checked from the computer itself. `false` shows "Hark can't reach itself at that address. Check that Tailscale is connected." and the QR is still offered.

---

## 11. UX

T3 Code's look, through the tokens `apps/web/src/styles.css` already mirrors: same type, radii, colours, light and dark by system setting. New screens use the existing `Button`, `Kbd`, `Notices` and card styles. Every control is reachable by keyboard and labelled.

### 11.1 First run

One centred card (the `PairScreen` layout), with a three-part progress line: T3 Code · OpenAI · Microphone. Until `prefs.setupCompleted`, a step already satisfied in `AdminStatus` is skipped and the Microphone step is always shown, so an interrupted setup resumes where it stopped. Afterwards setup reopens only on a step whose requirement is lost (no sign-in, no key).

| Screen         | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Welcome        | Logo. "Talk to T3 Code out loud". "Three steps, no terminal." Small print: "Hark is an independent project. It is not affiliated with or endorsed by T3 Tools, Inc. T3 Code is their trademark." **Get started**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Existing setup | Instead of Welcome when `secrets.cliCopy` has a value the vault lacks. "Hark is already set up on this computer" with two rows: "T3 Code: connected, Auto access, 26 days left" and "OpenAI key: sk-…a1b2". "Hark will keep these in the system keychain from now on." **Use this setup** (adopts, then goes to the first unsatisfied step). Link: "Set up again instead".                                                                                                                                                                                                                                                                                                                                                                               |
| 1 · T3 Code    | Found and running: "T3 Code 0.1.13 is running on this computer." Then "What may voice do?" as three radio rows: **Auto** (preselected) "Start, steer and stop threads." · **Full access** "Also create and change projects. Threads started by voice run without review." · **Read only** "Answer questions. Voice cannot change anything." **Connect** → "Connecting… no code needed." → "Connected with Auto access. Hark renews this by itself." Other states: §8.5. Two targets: a radio list "Which T3 Code should voice control?" first. Link at the bottom: "Can't find T3 Code?" opens a field for the T3 data folder and, on Windows, "T3 Code runs in WSL" with a distro list from `wsl.exe --list --verbose` (UTF-16; parse as T3 Code does). |
| 2 · OpenAI     | "OpenAI API key" password field, paste allowed. Link "Get a key" to `https://platform.openai.com/api-keys`. "Voice is billed to this key by OpenAI: $0.05 a minute while active, $0.02 on standby, plus the backend model's tokens." "Your audio goes from this computer straight to OpenAI, under your API account's terms." **Save** checks the key. With `OPENAI_API_KEY` in the environment: "Using OPENAI_API_KEY from this computer's environment." and **Continue**, with "Use a different key".                                                                                                                                                                                                                                                  |
| 3 · Microphone | **Allow microphone** (macOS, when not yet decided). Then the microphone and speaker pickers and a live level bar: "Say something. The bar should move." **Continue** is enabled once a level above 0.05 was seen, or by "Continue anyway".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Finish         | Two checkboxes, both on: "Start Hark when I log in", "Call from anywhere with ⌃⌥H" (the platform's default shortcut). **Start talking** saves both through `prefs.set` with `setupCompleted: true` and opens the main window.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### 11.2 Main window

The existing `Workspace`: orb, **Call** button, captions, thread cards, "While you were away", minutes today. In the app:

- The header is the title bar: `-webkit-app-region: drag`, its buttons `no-drag`; left padding 80 px on macOS for the window buttons, right padding 140 px on Windows for the caption buttons. It keeps the logo, "Hark", the environment chip, and adds **Pair a phone** and **Settings**.
- The environment chip reads "T3 Code" with a green dot, "T3 Code isn't running" with amber, or "Reconnect" with red. Clicking it opens Settings → T3 Code.
- Thread cards open T3 Code's thread link in the default browser, as in the web app.
- `Space` mutes, `Esc` hangs up, as today, when the window has focus.
- The footer shows minutes today and the access level. No "Unpair".

### 11.3 Tray

Icons, generated by `scripts/icons.mjs` from the logo's ring: macOS template images (black with alpha, `…Template.png` and `@2x`, 16 pt) in three glyphs: ring with dot (idle), filled disc (on a call), ring with a slash (muted). Windows: the same three in colour, 16 and 32 px. Tooltip: "Hark", or "Hark · on a call".

Windows: left click shows or hides the window; right click opens the menu. macOS: click opens the menu.

| Menu item              | When                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status line (disabled) | "Ready" · "2 updates waiting. Call to hear them." · "On a call · Listening · 3:12" · "Finish setting up Hark" · "T3 Code isn't running" · "Another Hark is running" |
| **Call**               | Ready. Shows the window and starts the call. Opens setup instead while setup is incomplete.                                                                         |
| **Hang up**            | On a call.                                                                                                                                                          |
| **Mute** (checkbox)    | On a call.                                                                                                                                                          |
| Open Hark              | Always.                                                                                                                                                             |
| Pair a phone…          | Setup complete.                                                                                                                                                     |
| Settings…              | Always.                                                                                                                                                             |
| Restart to update      | An update is downloaded. Disabled, with "after this call", during a call.                                                                                           |
| Quit Hark              | Always. Ends any call first.                                                                                                                                        |

### 11.4 Shortcuts

| Shortcut        | macOS default         | Windows default | Registered         | Does                                                           |
| --------------- | --------------------- | --------------- | ------------------ | -------------------------------------------------------------- |
| Call or hang up | `Control+Alt+H` (⌃⌥H) | `Alt+Shift+H`   | While the app runs | Idle: shows the window and starts a call. On a call: hangs up. |
| Mute            | `Control+Alt+M` (⌃⌥M) | `Alt+Shift+M`   | Only during a call | Toggles mute.                                                  |

Windows avoids `Ctrl+Alt`, which is AltGr on many keyboards. A call started by shortcut always shows the window: opening the microphone must be visible. `register` returning false (another app holds the combination) is reported in `shortcutsActive` and shown in Settings as "In use by another app" beside a recorder to choose another. Either shortcut can be turned off.

### 11.5 Settings

A sheet over the main window, one column, these sections:

| Section | Content                                                                                                                                                                                          |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| T3 Code | Which T3 Code, its version, the access level, "renews by itself" or the expiry date. **Change access** (the three radios, then reconnects). **Disconnect**. With two targets, the chooser.       |
| OpenAI  | "sk-…a1b2" and where it is kept ("in the system keychain", "in OPENAI_API_KEY", "in credentials.json, unencrypted"). **Replace**, **Remove**. Minutes today.                                     |
| Audio   | The pickers and level bar of setup.                                                                                                                                                              |
| Calls   | Announce: "Threads I started or messaged by voice" / "Every thread". "Remember the conversation between calls". "Hang up after N quiet minutes" (1–60). "Longest call" (5–240 minutes).          |
| Phone   | The address section of §10, then the device list with **Revoke**, then **Pair a phone**. A listener problem (§11.6) shows here.                                                                  |
| General | "Start Hark when I log in". The two shortcuts. **Open config file** (for voice, models, prompts and tool lists) with "Hark reads this file when it starts. Restart Hark after editing it."       |
| About   | Version; update state with **Check for updates** or **Restart to update**; **Run checks** (the doctor list); **Show log**; where the data is (`~/.hark`); the unofficial statement; the licence. |

When the command line has its own stored secrets (§7.4), the OpenAI and T3 Code sections each show the one-line note with **Remove** or **Use it**.

### 11.6 Error states

| State                          | Trigger                                   | Where                            | Text and actions                                                                                                                                                                                                                                                                                                 |
| ------------------------------ | ----------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Another gateway                | `blocked: other_gateway`                  | Full window                      | "Hark is already running in the background. A `hark serve` (version 0.1.0) started outside the app is using Hark's data. The app runs Hark itself, so only one can run." With `canStop`: the command, and **Stop it and continue**. Otherwise: "Stop it where you started it", and **Try again**. **Quit Hark**. |
| Bad file                       | `blocked: invalid_file`                   | Full window                      | "Hark can't read `config.json`." The validation message. **Open the file**, **Try again**.                                                                                                                                                                                                                       |
| Gateway crashed twice          | `blocked: crashed`                        | Full window                      | "Hark stopped unexpectedly." The message. **Restart Hark**, **Show log**.                                                                                                                                                                                                                                        |
| Second launch                  | Single-instance lock held                 | —                                | The second process exits; the first shows its window.                                                                                                                                                                                                                                                            |
| Port in use                    | `listen.error` is set                     | Settings → Phone                 | "Port 3774 is used by another program, so phones can't connect. Calls on this computer still work." **Try again**, and a field to change the port (`PATCH /config`, which listens again).                                                                                                                        |
| T3 Code not running            | Selected target not `running`             | Chip, tray status, Call disabled | "T3 Code isn't running. Open it to make calls." Clears by itself.                                                                                                                                                                                                                                                |
| T3 Code sign-in ended          | `t3_auth_expired`, renewal failed         | Notice, chip                     | §5.2 wording, **Reconnect** (runs sign-in at the stored level; setup step 1 if that fails).                                                                                                                                                                                                                      |
| T3 Code setup problems         | §8.5                                      | Setup step 1                     | §8.5.                                                                                                                                                                                                                                                                                                            |
| No key, key rejected           | `openai_auth`, `openai_key_rejected`      | Notice; setup step 2             | "OpenAI rejected the API key." **Enter a key**.                                                                                                                                                                                                                                                                  |
| Quota                          | `openai_quota`                            | Notice                           | Today's text.                                                                                                                                                                                                                                                                                                    |
| Model not available to the key | `openai_model_unavailable`                | Setup step 2                     | "This key can't use gpt-live-1.1." OpenAI's message. **Save anyway**.                                                                                                                                                                                                                                            |
| Offline at call start          | `live_rejected` without a status          | Notice                           | "Can't reach OpenAI. Check the internet connection."                                                                                                                                                                                                                                                             |
| Microphone blocked             | `microphone_denied`, or status `denied`   | Notice; setup step 3             | macOS: "Hark isn't allowed to use the microphone." **Open System Settings**, **Restart Hark**. Windows: "Windows is blocking the microphone for desktop apps." **Open Settings**.                                                                                                                                |
| No microphone                  | `getUserMedia` fails with `NotFoundError` | Notice                           | "No microphone found. Connect one and call again."                                                                                                                                                                                                                                                               |
| Microphone lost mid-call       | `microphone_lost`                         | Notice                           | §9.                                                                                                                                                                                                                                                                                                              |
| Call ended                     | Each `CLOSE_MESSAGES` reason              | Notice                           | Today's texts, with §5.2 wording.                                                                                                                                                                                                                                                                                |
| Keychain value unreadable      | `secrets.unreadable` not empty            | Notice; setup reopens            | §7.4.                                                                                                                                                                                                                                                                                                            |
| Keychain refuses to save       | `keychain_failed`                         | Under the field being saved      | "Hark couldn't save to the system keychain." **Try again**. macOS: "Unlock the login keychain in Keychain Access if it is locked."                                                                                                                                                                               |
| Shortcut taken                 | `shortcutsActive.*` false                 | Settings → General               | §11.4.                                                                                                                                                                                                                                                                                                           |
| Phone address problems         | §10 states and errors                     | Pairing sheet, Settings → Phone  | §10.                                                                                                                                                                                                                                                                                                             |
| Update failed                  | `UpdateState.status: "error"`             | Settings → About only            | "Couldn't check for updates." The message. **Try again**. Never a dialog.                                                                                                                                                                                                                                        |
| Updates off                    | `status: "off"`                           | Settings → About                 | "This build doesn't update itself." Link to the releases page.                                                                                                                                                                                                                                                   |

---

## 12. Packaging, signing, updates, CI

### 12.1 Build

`pnpm build` (core, web, gateway) then `pnpm --filter @hark/desktop build`: tsdown writes `dist/main.mjs` and `dist/preload.cjs`; `copy-web.mjs` copies `apps/web/dist` to `dist/web`. The asar contains `dist/**` and `package.json`, about 1 MB.

`apps/desktop/package.json` lists everything, `electron` and `electron-updater` included, under `devDependencies` and has no `dependencies`: the bundles are complete, and electron-builder then has no module tree to collect from pnpm's linked `node_modules`.

| Script  | Runs                                                                        |
| ------- | --------------------------------------------------------------------------- |
| `build` | tsdown, then `copy-web.mjs`                                                 |
| `dev`   | `build`, then `electron .` (honours `HARK_HOME`; no sealer, no updater)     |
| `test`  | Vitest on the pure modules. Part of `pnpm check`; needs no Electron binary. |
| `e2e`   | The Playwright tests of §15. Not part of `pnpm check`.                      |
| `pack`  | `electron-builder --dir`, unsigned                                          |
| `dist`  | `electron-builder`, signed when the variables of §12.3 are set              |

The root `package.json` gains `build:desktop` (`pnpm build && pnpm --filter @hark/desktop build`).

Icons come from `apps/web/scripts/icons.mjs`: `build/icon-mac.png` (1024 px, the logo on a rounded square of 824 px with transparent margin, as macOS expects), `build/icon-win.png` (256 px, full square), `build/tray/*`. electron-builder converts the PNGs to `.icns` and `.ico`. The generated files are committed, as the web icons are.

### 12.2 electron-builder

```ts
export default {
  appId: "dev.hark.desktop",
  productName: "Hark",
  directories: { output: "release", buildResources: "build" },
  files: ["dist/**", "package.json"],
  asar: true,
  npmRebuild: false,
  artifactName: "Hark-${version}-${os}-${arch}.${ext}",
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
  },
  mac: {
    icon: "build/icon-mac.png",
    category: "public.app-category.developer-tools",
    minimumSystemVersion: "12.0",
    target: [
      { target: "dmg", arch: ["universal"] },
      { target: "zip", arch: ["universal"] }, // the updater needs the zip
    ],
    hardenedRuntime: true,
    entitlements: "build/entitlements.mac.plist",
    entitlementsInherit: "build/entitlements.mac.plist",
    extendInfo: {
      NSMicrophoneUsageDescription:
        "Hark uses the microphone so you can talk to your T3 Code workspace.",
    },
  },
  win: {
    icon: "build/icon-win.png",
    target: [{ target: "nsis", arch: ["x64"] }],
    // azureSignOptions: added by the release job when the Azure variables are set (§12.3)
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    differentialPackage: true,
    deleteAppDataOnUninstall: false,
  },
  publish: [{ provider: "github", owner: "rdewolff", repo: "hark", releaseType: "release" }],
};
```

`build/entitlements.mac.plist`: `com.apple.security.cs.allow-jit` and `com.apple.security.device.audio-input`, both true. electron-builder's default file also carries `allow-unsigned-executable-memory` and `disable-library-validation`; Hark has no native modules, so start without them and add `allow-unsigned-executable-memory` only if the notarized build fails to start (A, step 11).

These fuse values are the ones verified in §0. Built (§0.4): unsigned builds are signed ad hoc without the hardened runtime, which an ad-hoc signature could only keep with `disable-library-validation`. Release builds keep the inspect fuse off, so Playwright drives the unpackaged app and `--self-test` covers the packaged one (§6.5).

Uninstalling leaves `~/.hark` and Electron's user-data folder, so a reinstall keeps the setup. The README says how to remove them, and on macOS the "Hark Safe Storage" keychain entry.

### 12.3 Signing

Placeholders only. Nothing in this table is a value.

| Platform | Needs                                                                                                                              | Secrets and variables (GitHub Actions)                                                                                                                                                                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS    | An Apple Developer Program team with a **Developer ID Application** certificate, and an App Store Connect API key for notarization | `CSC_LINK` (base64 `.p12`), `CSC_KEY_PASSWORD`, `APPLE_API_KEY_P8` (the key's text; the job writes it to a file and sets `APPLE_API_KEY` to that path), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`. Variable `APPLE_TEAM_ID`.                |
| Windows  | Azure Trusted Signing (T3 Code's route), or a code-signing certificate held in a cloud HSM                                         | `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`. Variables `AZURE_TRUSTED_SIGNING_ENDPOINT`, `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`, `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`, `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`. |

- macOS signing and notarization are required for v1: an unsigned app cannot be opened without a trip to System Settings, cannot update itself, and would prompt for the keychain after every update (A).
- Windows can ship unsigned at first (§16): the installer and updates work, with a SmartScreen warning on install. When signed, electron-updater checks the publisher of each update.

### 12.4 Updates

`electron-updater`, bundled. `autoDownload = true`, `autoInstallOnAppQuit = true`, `allowPrerelease = false`. A check at start and every 4 hours, only when `app.isPackaged` and not in a test run. On macOS the system updater refuses an unsigned app; such a build never ships, and its error shows in About like any other. `UpdateState` (§6.3) is derived from the updater's events. **Restart to update** calls `quitAndInstall` after the shutdown sequence of §4.3; it is refused during a call. Both `import { autoUpdater } from "electron-updater"` and the default import load once bundled (V).

### 12.5 CI

`.github/workflows/ci.yml`, on pushes and pull requests:

| Job       | Runner                           | Does                                                                                                                                                                                                                                                                |
| --------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`   | `ubuntu-latest` (as today)       | `pnpm check`, `pnpm build`. Includes the desktop package's type-check and unit tests; the Electron binary is not needed for either.                                                                                                                                 |
| `desktop` | `macos-latest`, `windows-latest` | Build; `pnpm --filter @hark/desktop e2e` (Playwright, unpackaged); `electron-builder --dir` unsigned (`CSC_IDENTITY_AUTO_DISCOVERY=false`); run the packaged binary with `--self-test`. On Windows also the `t3.cmd` test of §15. Cache Electron's download folder. |

`.github/workflows/release.yml`, on a `v*` tag:

| Job       | Runner           | Does                                                                                                                                         |
| --------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `check`   | `ubuntu-latest`  | As above. Fails if the tag, `VERSION` in `state.ts` and the package versions differ.                                                         |
| `mac`     | `macos-latest`   | Universal build, signed and notarized, `--publish never`. `--self-test` on the result. Uploads the dmg, zip, blockmaps and `latest-mac.yml`. |
| `windows` | `windows-latest` | NSIS build, signed when the Azure variables exist, `--publish never`. `--self-test`. Uploads the exe, blockmap and `latest.yml`.             |
| `gateway` | `ubuntu-latest`  | `pnpm --filter @hark/gateway pack`, as for 0.1.0.                                                                                            |
| `draft`   | `ubuntu-latest`  | `gh release create "$TAG" --draft` with every artifact. Only this job has `contents: write`.                                                 |

A person installs both artifacts from the draft, runs the checks of §15 marked "each release", then publishes. Only then do installed apps see the update.

---

## 13. Security

| Risk                                                              | Control                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Something other than the app's window gets admin access           | `trusted` is set only by the scheme handler in the main process (§4.2). Admin routes answer 404 otherwise, including to a paired device with a valid token. Tested in step 2.                                                                                                     |
| A paired phone raises Hark's access to T3 Code, or mints pairings | Those are admin routes; a device token cannot call them.                                                                                                                                                                                                                          |
| The window is navigated to, or frames, hostile content            | Navigation locked to `hark-app://app`, new windows denied, the gateway's CSP (`script-src 'self'`, `frame-ancestors 'none'`), sandbox, context isolation, bridge sender check. No remote content is ever loaded.                                                                  |
| Thread text steers the app                                        | Thread titles and messages are rendered as text by React. They never reach the bridge or an admin route as instructions. SPEC.md §9 covers the voice side.                                                                                                                        |
| Another program reads the OpenAI key                              | D6, D12, §7.4, with the limits stated there for Windows.                                                                                                                                                                                                                          |
| Another program runs code as the app                              | Fuses of §12.2, hardened runtime, no `disable-library-validation`, asar integrity.                                                                                                                                                                                                |
| The bearer token is sent to an impostor on T3 Code's port         | A located origin is used only when the record's pid is alive and the endpoint identifies as T3 Code (§8.1). While T3 Code is not found running, requests still go to the address the sign-in was made at, as in 0.1: a program that takes that port then would receive the token. |
| Command injection through paths and names                         | `t3` and `tailscale` are run without a shell, by absolute path. The one `cmd.exe` line uses constant arguments and rejects paths with shell characters (§8.2). WSL scripts go on stdin with single-quoted values and a validated distro name (§8.3).                              |
| Silent renewal widens access                                      | Renewal reuses the level the user chose and nothing else (§8.4). The level changes only through Settings.                                                                                                                                                                         |
| A tampered update                                                 | HTTPS from GitHub, the `sha512` in `latest*.yml`, macOS signature validation by the system updater, publisher check on signed Windows builds.                                                                                                                                     |
| The app changes system configuration behind the user's back       | `tailscale serve`, `launchctl` and stopping another gateway each show the exact command and run only on a click.                                                                                                                                                                  |
| A call nobody meant to start                                      | The shortcut shows the window; the tray icon changes; standby and the 10-minute quiet hang-up of SPEC.md §5.7 bound the cost.                                                                                                                                                     |
| Looking official                                                  | D13.                                                                                                                                                                                                                                                                              |

`SECURITY.md` gains the vault, the trusted scheme and the admin routes.

---

## 14. Build order

Each step ends with `pnpm check` green and the listed check.

| Step | Build                                                                                                                                                                         | Done when                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Gateway seams with no behaviour change: `lib.ts`, `service.ts`, `mountWeb`, `createStaticApp`, `host` in the snapshot and health, `log.setSink`, wording by audience in core. | The existing gateway and core tests pass untouched. `hark serve`, `login`, `doctor` print what they printed. New tests: `createStaticApp` serves the page and answers `/v1/state` with 503; `describeError` and `describeNotice` per audience.                                                                                                                                                                                    |
| 2    | Trusted requests, the admin routes except T3 and remote, the vault, the lock, the CLI changes of §5.4.                                                                        | Vitest, with a fake sealer: `app.request("/v1/state", {}, { trusted: true })` is 200 with no token and 401 without the env; every admin route is 404 without it, even with a device token; a trusted event stream survives; vault split, adopt, clear and unreadable; a second `startGateway` on the same home is blocked, on another home is not; a stale lock is taken over; `hark serve` refuses under a held lock.            |
| 3    | `t3-locate.ts` (native), the `cmd` runner, liveness, live origin, `revokeToken`, `signIn`, renewal, the T3 admin routes.                                                      | Fake-runner tests for every row of §8.2 and every code of §8.5, against the fake T3's new sign-in endpoints; renewal at 6 days left signs in and revokes the old token there; a dead pid yields `running: false`. On `windows-latest`: a `t3.cmd` stub in a folder with a space in its name is run through the real `cmd.exe` and its JSON is read. On a Mac with T3 Code, the opt-in real test signs in through the admin route. |
| 4    | `apps/desktop` shell: boot, scheme, window, bridge, prefs, log, single instance, `--self-test`. Web: `DesktopApp` with the boot gate and `Workspace` without pairing.         | `pnpm --filter @hark/desktop dev` with a prepared `HARK_HOME` opens on the call screen. `--self-test` passes unpackaged on macOS and Windows runners. Playwright: the window reaches the call screen; a prepared held lock shows the blocked screen; **Try again** recovers after the lock is removed.                                                                                                                            |
| 5    | The call in the app: device choice, track replacement, microphone bridge, sleep blocker, hide on close, call reporting and commands.                                          | Playwright with the fake OpenAI and a loopback peer (§15): **Call** reaches "Listening"; a scripted transcript shows as a caption; closing the window leaves the call connected 5 seconds later; a `hang-up` command ends it. Passes on both runners. A person makes one real call on a Mac (§15).                                                                                                                                |
| 6    | Setup and Settings, with every state of §8.5 and §11.6 that needs no native surface.                                                                                          | Playwright against fakes: an empty home completes setup with a fake `t3` and a fake models endpoint and lands on the call screen; a home with a CLI copy shows "Existing setup" and adopts it; a rejected key, a stopped T3 Code and a wrong-kind code each show their text.                                                                                                                                                      |
| 7    | Tray, shortcuts, start at login, application menu, the close notice.                                                                                                          | Unit tests for the menu model per `TrayState`. Playwright, through the main process: the tray menu's items in idle and in a call; a shortcut already registered reports inactive. A person checks the icons in light and dark on both platforms.                                                                                                                                                                                  |
| 8    | Phones: pairing sheet, devices, `remote.ts`, the remote admin routes.                                                                                                         | Fake-runner tests for each row of §10, built from the JSON shapes recorded in §0. Playwright: with a `publicUrl`, a code from the sheet pairs through the TCP listener and the sheet shows the device. A person turns Serve on from the app and pairs a real phone.                                                                                                                                                               |
| 9    | WSL: the probe, the `wsl` runner, the chooser.                                                                                                                                | Fake `wsl.exe` tests: probe output parsed; loopback preferred, IP used when loopback fails; a failing probe yields `selfSignIn: false`. A person on Windows with T3 Code's WSL backend signs in without a code. Until that check has passed, the README says WSL may need a pasted code.                                                                                                                                          |
| 10   | Icons, electron-builder config, fuses, the `desktop` CI job.                                                                                                                  | On both runners the unsigned packaged app passes `--self-test`. On macOS `lipo -archs` on the app's executable prints both architectures. `ELECTRON_RUN_AS_NODE=1` does not turn the packaged app into Node.                                                                                                                                                                                                                      |
| 11   | Signing, notarization, `updates.ts`, the release workflow.                                                                                                                    | A signed, notarized dmg opens on a Mac that has never seen it, with no warning. The sealed key survives an update without a keychain prompt. An app at version N installs N+1 from a published test release on both platforms. Windows: signed, or unsigned by the decision in §16.                                                                                                                                               |
| 12   | README (a "Desktop app" quick start above the CLI one), SECURITY.md, SPEC.md pointers.                                                                                        | The README's first screen is: download, open, three steps.                                                                                                                                                                                                                                                                                                                                                                        |

Steps 1–3 are worth shipping by themselves: they fix the pid check, Windows `t3.cmd`, the stale origin and the 30-day chore for `hark serve`.

---

## 15. Verification plan

**The loopback call test.** No OpenAI key, no person. The Playwright test starts `startFakeT3` and `startFakeOpenAI`, launches the app with `HARK_E2E=1` (which adds Chromium's fake-device switches and nothing else) and a prepared home pointing `live.baseUrl` and `t3Origin` at the fakes. It opens a second hidden window from the main process as the "OpenAI peer": on `POST /live/sessions` the fake calls into that page, which answers the offer with a real `RTCPeerConnection`, sends an oscillator track, and sends `session.started` on the `oai-events` channel. The fake's sideband then plays transcript events. The app's page is a real call end to end, with real ICE on loopback. V: each piece (the Playwright driver, a second window from the main process, a loopback peer, the fake device) ran in the spikes; the assembled test is step 5.

The end-to-end tests import the fakes from `apps/gateway/test/fakes.ts` by relative path. For the setup flows they point `T3CODE_HOME` at a temporary folder holding a `server-runtime.json` with the fake T3's origin and the test process's own pid, and `T3CODE_CLI_PATH` at a fake `t3` (a shell script, or a `.cmd` on Windows) that prints the JSON of §8.2. Playwright receives new windows as events: wait for the `window` event after creating the peer.

| What                                                                                | A Mac, no person (agent or CI)                           | Windows                                     | Needs a person                                                                                             |
| ----------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Gateway logic: trust, admin routes, vault, lock, locate, renewal, Tailscale parsing | Vitest with fakes                                        | Same tests on `windows-latest`              | —                                                                                                          |
| Running `t3`                                                                        | Fake script; opt-in real test where T3 Code is installed | `t3.cmd` stub through real `cmd.exe`, in CI | Windows with T3 Code installed: once                                                                       |
| WSL                                                                                 | Fake `wsl.exe`                                           | Fake `wsl.exe`                              | Windows + WSL + T3 Code: once, and when T3 Code changes its WSL layout                                     |
| Scheme, static files from the asar, event stream                                    | `--self-test`, unpackaged and packaged                   | Same, in CI                                 | —                                                                                                          |
| The call UI and WebRTC                                                              | Loopback call test                                       | Same, in CI                                 | A real call with a real microphone and speakers, window hidden for a minute: Mac and Windows, each release |
| Microphone permission                                                               | Status mapping, unit-tested                              | Same                                        | The macOS prompt, a refusal and recovery; the Windows privacy switch off and on: once per platform         |
| Setup and Settings flows                                                            | Playwright against fakes                                 | Same, in CI                                 | A first run on a machine that never had Hark: each release                                                 |
| Tray, shortcuts, start at login                                                     | Menu model; registration result                          | Same                                        | Look in light and dark; log out and in; a shortcut clash: once per platform                                |
| Replacing a running `hark serve`                                                    | Lock and health logic with a second gateway process      | Same                                        | A machine with the README's LaunchAgent: once                                                              |
| Phone pairing                                                                       | Pairing through the TCP listener                         | Same                                        | A real phone over Tailscale; **Turn on phone access** on a machine without a Serve entry: once             |
| Keychain                                                                            | Fake sealer                                              | Fake sealer                                 | Signed build: first save has no prompt; after an update no prompt; DPAPI round trip on Windows             |
| Packaging                                                                           | `--dir` build, fuses, both architectures present         | NSIS build, in CI                           | Install from the dmg and the exe on clean machines: each release                                           |
| Signing and notarization                                                            | The release job's own verification (`spctl`, `stapler`)  | `Get-AuthenticodeSignature`, in the job     | Gatekeeper and SmartScreen on clean machines: each release                                                 |
| Update N → N+1                                                                      | —                                                        | —                                           | Both platforms, from a published test release: first release, then when `updates.ts` changes               |

Hard rules for anyone running these on a machine that has Hark or T3 Code in use: set `HARK_HOME` to a temporary folder and `listen` to a free port; never write under `~/.t3/userdata`; the opt-in real-T3 test is the only one that creates a T3 credential, and it revokes it.

---

## 16. Open questions for the owner

1. **Signing identities.** Which Apple Developer team signs Hark, and does it have a Developer ID Application certificate (only the account holder can create one)? For Windows: Azure Trusted Signing if the account is eligible, a certificate in a cloud HSM, or unsigned for the first releases with a SmartScreen warning. Steps 10 and 11 wait on this; steps 1–9 do not.
2. **App identity.** `dev.hark.desktop` and the name `Hark` cannot change after the first signed release without losing the microphone permission, the keychain entry and the update path. Confirm both.
3. **Secrets on adoption.** The spec moves an existing CLI setup's key and token into the vault and removes them from `credentials.json`; `hark doctor` then reports them as held by the app. The alternative is to copy and leave the file as it is, which keeps `hark serve` usable as a fallback and protects nothing.
4. **Silent renewal.** D7 renews the T3 Code sign-in without asking, at the same level, for the app and for `hark serve`. T3 Code's 30 days are meant as a checkpoint; Hark would no longer stop at it. `t3AutoRenew: false` restores today's behaviour.
5. **Defaults that act for the user.** Start at login on; the call shortcut on, with ⌃⌥H and Alt+Shift+H. Either could be opt-in instead.
6. **Replacing the README's LaunchAgent from the app** (`launchctl bootout` and `disable`, on a click, command shown). Or instructions only.
7. **Tailscale from the app.** Running `tailscale serve` on a click, with the command shown. Or keep it to detection and instructions.
8. **WSL in the first release.** The route is specified from T3 Code's source and cannot be verified without a Windows machine that has WSL and T3 Code. Ship it marked untested with the pasted-code fallback, or hold it until someone has run step 9's check.
9. **One macOS download or two.** Universal is one file of roughly twice the size. Separate Apple silicon and Intel builds are smaller and add a choice to the download page.
10. **Trade dress.** `TRADEMARK.md` lists "visual trade dress" among T3 Tools' marks. Hark already mirrors T3 Code's colours and type, on the owner's direction, with its own name and icon. A desktop app makes the resemblance more visible. If that needs to change, it is one CSS file.

---

## 17. Alternatives rejected

| Alternative                                                                      | Why not                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Tauri 2**                                                                      | Two WebRTC engines: WebView2 on Windows, WKWebView on macOS, where the microphone and WebRTC behave differently from the Chromium the web app is verified on. The call is the product, so that risk lands in the worst place. Tauri has no Node: the gateway would need a per-platform sidecar binary of 60 MB or more, which erases the size advantage, plus Rust in the build and in CI. Tray, shortcuts and updates are on par with Electron. |
| A native shell per platform (Swift, WinUI) around a web view                     | Two codebases, the same web-view and sidecar problems.                                                                                                                                                                                                                                                                                                                                                                                           |
| The gateway as a signed double-clickable binary that opens the browser           | The thinnest option, and it does remove the terminal. No tray, shortcut or call that outlives a tab; the microphone permission belongs to the browser; the local browser still has to be authorized somehow; no sealed key.                                                                                                                                                                                                                      |
| Electron Forge                                                                   | Fine for building. electron-builder brings the updater, the GitHub feed, NSIS differential updates, fuses and Azure signing in one config, and it is what the reference uses.                                                                                                                                                                                                                                                                    |
| The gateway as a child process or `utilityProcess`                               | D2. It would add a control channel and a secrets hand-over to protect against crashes that would end the call either way.                                                                                                                                                                                                                                                                                                                        |
| Loading the UI from `http://127.0.0.1:3774` with a token passed by preload       | Works, and was the first design. It needs a token for the local window, depends on owning the port (a foreign server there would receive the bridge), and puts the admin operations behind either IPC or token scopes. The custom scheme removes all three.                                                                                                                                                                                      |
| Admin operations as Electron IPC calls                                           | Each would need a handler, a type and a test harness that starts Electron. As routes they reuse the gateway's tests and `HarkApi`'s error handling.                                                                                                                                                                                                                                                                                              |
| `@napi-rs/keyring` shared by the app and the CLI                                 | A native module to ship and sign. On macOS the CLI's Node would be prompted for the entry, again after each Node upgrade, and once allowed every Node script could read it. On Windows any program of the user can read it.                                                                                                                                                                                                                      |
| Sealed fields inside `credentials.json`                                          | The 0.1.0 CLI rewrites that file with only the keys it knows (§7.4).                                                                                                                                                                                                                                                                                                                                                                             |
| Keeping the plaintext file as the only store                                     | Simplest, and fully shared with the CLI. It leaves the OpenAI key readable by every process of the user on a machine whose purpose is to run coding agents.                                                                                                                                                                                                                                                                                      |
| Shipping `hark` inside the app, as T3 Code ships `t3`                            | D12.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Attaching the app to a running `hark serve`                                      | D5.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A second, hidden window that holds the call                                      | It would let the visible window be destroyed. A hidden window already keeps the call (V), with one page instead of two that must stay in sync.                                                                                                                                                                                                                                                                                                   |
| Hark's own relay or tunnel for phones                                            | A service to run and to trust with access to T3 Code. Tailscale is already the README's answer.                                                                                                                                                                                                                                                                                                                                                  |
| Pairing phones over plain HTTP on the local network                              | Browsers refuse the microphone there, and both mobile platforms block cleartext by default.                                                                                                                                                                                                                                                                                                                                                      |
| Copying T3 Code's backend manager, shell-environment discovery and update system | About 5,000 lines solving problems Hark does not have: a heavy server with native modules, provider CLIs on `PATH`, release channels and managed policy.                                                                                                                                                                                                                                                                                         |
