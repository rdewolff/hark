<p align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="Hark logo">
</p>

<h1 align="center">Hark</h1>

<p align="center">
  <strong>Control T3 Code by voice from your desktop, browser, phone or Apple Watch.</strong>
</p>

<p align="center">
  <a href="https://github.com/rdewolff/hark/actions/workflows/ci.yml"><img src="https://github.com/rdewolff/hark/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.6-339933" alt="Node.js 22.6 or newer">
  <img src="https://img.shields.io/badge/T3%20Code-%E2%89%A5%200.1.13-18181b" alt="T3 Code 0.1.13 or newer">
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshot-dark.png">
    <img src="docs/assets/screenshot-light.png" width="760" alt="The Hark web app: a Call button, a summary of what happened while you were away, and thread cards that are working, awaiting input, completed or pending approval">
  </picture>
</p>

Ask “Which threads need my input?” Hark checks your T3 Code workspace and reads out the questions. Answer one, ask an agent to run a test, or start a new thread without going back to your keyboard.

[Desktop setup](#desktop-app) · [Command line](#command-line) · [Pair a phone](#mobile-app) · [Apple Watch](#apple-watch) · [Voice commands](#using-it) · [Privacy](#privacy-and-security)

## What's new in the beta

**December 22, 2026 · Desktop and gateway 0.3.0**

- **Talk with one thread.** Say “Open the login thread”, or press **Enter** next to it, and the call is with that thread alone until you leave. See [Talk with one thread](#talk-with-one-thread).

**December 15, 2026 · Desktop and gateway 0.2.1 · iOS 1.0 (8) · T3 Code 0.1.16**

- **Personalize Hark by voice.** Say “Remember to answer in French and give me the result first.” Hark asks before saving. You can also [edit the shared prompt](#personalize-hark) on your phone or the host computer.
- **Choose what stays on screen.** Turn live captions and the keep-awake option on or off independently on each phone. Rotate an iPhone to see the call and threads side by side.
- **Follow pull requests.** Hark announces failures and final updates for watched pull requests. Routine progress stays quiet.
- **Use a second Mac.** [Connect to an existing gateway](#use-another-mac-as-the-gateway) with a separate pairing code. Your OpenAI key and T3 Code sign-in stay on the host.

> [!NOTE]
> The iOS beta is available to invited internal testers through TestFlight. These notes describe the installed beta builds. A source checkout may be older. If the mobile prompt editor asks for an update, update the gateway on the host computer too.

Hark is an independent project. It is not affiliated with or endorsed by T3 Tools, and "T3 Code" is their trademark.

## Desktop app

Run Hark on the computer that runs T3 Code. You need an OpenAI API key with access to GPT-Live.

1. Open Hark for macOS or Windows. Check [GitHub Releases](https://github.com/rdewolff/hark/releases) for a packaged build, or use the source build below.
2. Connect to T3 Code, enter your OpenAI API key and allow microphone access.
3. Press **Call** or use <kbd>⌃⌥H</kbd> on macOS or <kbd>Alt+Shift+H</kbd> on Windows. Try “What’s running right now?”

Closing the window keeps Hark in the menu bar or system tray. To connect your phone, choose **Pair a phone**. The app can turn on [Tailscale](https://tailscale.com) Serve to give your phone a private HTTPS address.

<details>
<summary>Build the desktop app from source</summary>

From the repository root, run the following commands with [Node.js and pnpm installed](#requirements).

```sh
pnpm install
pnpm build:desktop
pnpm --filter @hark/desktop run dist
```

The output is in `apps/desktop/release`. Local builds use ad hoc signing on macOS and are unsigned on Windows. T3 Code inside WSL is untested and may require a pasted sign-in code. See [desktop verification notes](SPEC-DESKTOP.md#0-status-v020).

</details>

If you already use `hark serve`, the app offers to take over your setup on first run: your paired phones, phone address and history carry over, and the OpenAI key and T3 Code sign-in move into the system keychain. The app replaces a running `hark serve` (it shows the exact command first); only one can run.

### Use another Mac as the gateway

To share an existing gateway with a second Mac, quit Hark on the second Mac. Put the host's private HTTPS origin in `~/.hark/remote.json` on the second Mac, for example `{"origin":"https://your-mac.your-tailnet.ts.net:8444"}`. Use the address shown by **Pair a phone** on the host. Keep both Macs connected to the same private network.

Open the packaged Hark app on the second Mac and enter a new pairing code from the host. Each device has its own pairing. The second Mac encrypts its device token with macOS Keychain and runs the packaged interface without starting another gateway. Voice settings, the base prompt and T3 Code access stay on the host. Keep the host awake and Hark running. Audio devices, shortcuts and Dock settings are local to the second Mac.

To return to standalone mode, quit Hark on the second Mac and move `remote.json` out of `~/.hark` before reopening the app. Revoke the second Mac's pairing on the host when you no longer need it.

## Command line

For a computer without a desktop (a server, Linux), the same gateway runs as the `hark` command. On the computer that runs T3 Code:

```sh
git clone https://github.com/rdewolff/hark && cd hark
pnpm install && pnpm build
npm install -g ./apps/gateway   # the `hark` command
hark login                      # connects Hark to T3 Code and stores your OpenAI API key
hark serve                      # leave it running
hark pair                       # in another terminal: open the link it prints, then press Call
```

To use your phone, put the gateway behind HTTPS first ([step 3](#3-reach-it-from-your-phone)), and [keep it running](#keep-it-running) as a service.

## How it works

```mermaid
flowchart LR
  you((You)) <-->|mic and speaker, WebRTC| live["GPT-Live (OpenAI)"]
  live <--> backend["Backend model (OpenAI)"]
  app["Web or mobile app"] -->|start call, captions, thread cards| gw["hark serve (on your T3 machine)"]
  gw <-->|control connection| live
  gw <-->|/mcp: tools and events, on localhost| t3["T3 Code"]
```

- **GPT-Live** holds the conversation. When you ask for something, it hands the request to a backend model.
- **The backend model** selects a tool for your request. The gateway discovers tools from T3 Code, filters them for the session and handles Hark’s own prompt settings locally.
- **`hark serve`** runs next to T3 Code. It holds the OpenAI key and the T3 sign-in, runs those tool calls against T3 on localhost, and follows T3's events so it can tell you when a thread finishes, fails, or asks you something.
- **Paired clients** show captions and thread cards. Each keeps its own device token. The host holds the service credentials.
- **A watch** has no WebRTC, so it holds no call of that kind. It sends one recorded or typed request to `hark serve`, through the iPhone app, and the same backend model and tools answer it ([Apple Watch](#apple-watch)).

[SPEC.md](SPEC.md) has the full design, what has been verified, and the open questions.

## Requirements

- T3 Code 0.1.13 or newer on the gateway computer. The tools available to Hark depend on your T3 Code version and access level.
- Node.js 22.6 or newer and pnpm for source builds and the command line.
- An OpenAI API key with access to GPT-Live. Voice costs $0.05 per minute while active and $0.02 while idle (standby), plus the backend model's tokens (`gpt-6-luna` by default).
- For a phone: an HTTPS address for the gateway. Browsers and phones only allow the microphone over HTTPS. [Tailscale](https://tailscale.com) is the simplest way.

## Set up

```sh
pnpm install
pnpm build
npm install -g ./apps/gateway     # installs the `hark` command, linked to this checkout
```

To install the gateway without cloning, take the tarball from the [latest release](https://github.com/rdewolff/hark/releases/latest) (`npm install -g ./hark-gateway-<version>.tgz`). `pnpm --filter @hark/gateway pack` builds the same tarball from a checkout.

### 1. Sign in to T3 Code

```sh
hark login
```

Run it on the computer that runs T3 Code. Hark then gets a one-time sign-in code from T3 Code's own `t3` command and approves itself, with no browser and no code to type. It asks what voice may do: **Auto**, or **Full access** if voice should also create and change projects and you accept that threads started by voice run without review (`--access full-access` skips the question). It then asks for your OpenAI API key (or set `OPENAI_API_KEY` when you run `hark serve`).

Two codes are easy to mix up. `hark login` connects Hark to T3 Code and needs no code on the same computer. `hark pair` (step 4) gives a code that adds your phone or browser to Hark.

When T3 Code runs on another computer, create a code there with `t3 auth pairing create` and run `hark login --origin <t3 url> --code <code>`. `hark login --browser` approves on T3 Code's page instead, which works only in a browser that is signed in to T3 Code; otherwise the page asks for a sign-in code.

The sign-in lasts 30 days. When T3 Code runs on the same computer, Hark renews it by itself in the last week, at the same access level, through the same `t3` command (set `"t3AutoRenew": false` to stop that and renew by hand with `hark login`). Otherwise it warns you a week ahead.

When the desktop app keeps the sign-in, `hark login` says so and leaves it alone (`--force` stores a separate one for the command line), and `hark serve` refuses to start while the app runs the gateway.

### 2. Run the gateway

```sh
hark serve
```

It listens on `127.0.0.1:3774`. Open that address on the same machine to use Hark in the browser.

#### Keep it running

`hark serve` stops when you close the terminal. To start it at login and restart it if it exits, run it as a service. Use absolute paths: services don't see your shell's `PATH`, and a Node version manager's path changes when you upgrade, so prefer a system Node such as Homebrew's.

On macOS, save this as `~/Library/LaunchAgents/dev.hark.gateway.plist`, then run `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.hark.gateway.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.hark.gateway</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>                                     <!-- which node -->
    <string>/opt/homebrew/lib/node_modules/@hark/gateway/dist/cli.mjs</string>  <!-- npm root -g -->
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Users/you/.hark/hark.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/you/.hark/hark.log</string>
</dict>
</plist>
```

After an upgrade, restart it with `launchctl kickstart -k gui/$(id -u)/dev.hark.gateway`.

On Linux, save this as `~/.config/systemd/user/hark.service`, then run `systemctl --user enable --now hark` (and `loginctl enable-linger` to keep it running while you're logged out):

```ini
[Unit]
Description=Hark gateway

[Service]
ExecStart=/usr/bin/node /usr/lib/node_modules/@hark/gateway/dist/cli.mjs serve
Restart=on-failure

[Install]
WantedBy=default.target
```

Sign-ins and pairings made with `hark login` and `hark pair` reach a running gateway without a restart.

### 3. Reach it from your phone

Put the gateway behind HTTPS on your tailnet, then tell Hark its public address:

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:3774
```

```jsonc
// ~/.hark/config.json
{ "publicUrl": "https://your-mac.your-tailnet.ts.net:8443" }
```

### 4. Pair a device

```sh
hark pair
```

Scan the QR code with the phone's camera to use the web app, or with the Hark mobile app. The code works once, for 5 minutes. `hark devices` lists paired devices and `hark revoke <id>` removes one.

`hark doctor` checks the whole chain: OpenAI key, T3 Code, the sign-in, the event stream and the web app.

## Using it

| Try saying                                              | What happens                                                                                        |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| “What needs my attention?”                              | Hark checks current thread status and pending questions.                                            |
| “In Website, start a thread to fix the login redirect.” | Hark sends a brief to a new T3 Code thread.                                                         |
| “Ask the login thread to add a regression test.”        | Hark sends a follow-up to the existing thread.                                                      |
| “Open the login thread.”                                | The call goes into that thread. Say “That's all” to come back to all of them.                       |
| “Stop the migration thread.”                            | Hark requests a normal stop. Say “Hang up” to end the call instead.                                 |
| “Which machines are connected?”                         | Hark checks linked T3 Code environments. Ask for a status update when work runs on another machine. |

Hark announces when a local thread you started or messaged finishes, fails or asks a question. If you’re away, you hear the updates at the start of the next call. In the browser, <kbd>Space</kbd> mutes and <kbd>Esc</kbd> hangs up.

### Talk with one thread

During a call, press **Enter** next to a thread, or say “Open the login thread”. From then on:

- What you say or type goes to that thread, in your words, without the hesitations. Hark adds nothing to it.
- You hear that thread's answers and questions. Updates from other threads wait, and Hark tells you about them when you leave.
- “That's all” or “We're done” leaves the thread, as do **All threads** and `Esc`. The call goes on. “Hang up” ends the call from anywhere.

A sub-agent's thread, or one on another machine, can't be entered. On the iPhone you can go in and out by voice; the buttons are in the web and desktop apps for now.

### Personalize Hark

On a paired phone, open **Settings → Assistant → Base prompt**. On the host desktop, open **Settings → Assistant**. Enter up to 4,000 characters and save. For example:

> Answer in French. Start with the result. If a test fails, tell me which test and what I can do next.

Ask “What are my saved instructions?” to check the prompt. Say “Just for this answer, be brief” for a one-off request. To remove custom instructions on your phone, tap **Reset to default**, then **Save**.

The prompt applies to new calls and voice messages on every paired device. Any paired device can read or change it. Keep secrets out of it. If another device saves first, copy your draft before reloading the latest version.

### Actions that need confirmation

Hark asks before saving a voice edit of the base prompt, or sending a reply that a Jira Service Management customer will see. Other issue comments are posted without asking. By default, it also asks before force-stopping a run, editing MCP servers, deleting a project or scheduled task, or unlinking a machine.

Some operations, such as inspecting CI logs, require an agent inside a T3 Code thread. Hark can offer to forward the request. You still approve permission requests in T3 Code using the link on the thread card.

## Configuration

`~/.hark/config.json` (set `HARK_HOME` to move the folder). Every key is optional.

| Key                                             | Default                     | What it does                                                                                   |
| ----------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------- |
| `listen`                                        | `"127.0.0.1:3774"`          | Address the gateway listens on. Keep it on localhost and use HTTPS in front.                   |
| `publicUrl`                                     | `null`                      | The HTTPS address phones use. Used in `hark pair` codes.                                       |
| `t3Origin`                                      | the running T3 server       | T3 Code's address, if not the one in `~/.t3/userdata/server-runtime.json`.                     |
| `live.model`, `live.voice`                      | `"gpt-live-1.1"`, `"marin"` | GPT-Live model and voice.                                                                      |
| `live.idleTimeoutS`                             | `30`                        | Seconds of silence before the session drops to the cheaper standby rate.                       |
| `backend.model`, `backend.reasoningEffort`      | `"gpt-6-luna"`, `"low"`     | The model that operates T3 Code.                                                               |
| `turns.transcriptionModel`                      | `"gpt-transcribe"`          | Transcribes a request recorded on a watch, which is answered without a call.                   |
| `turns.speechModel`                             | `"gpt-4o-mini-tts"`         | Reads the answer to such a request aloud. OpenAI ends its models on 6 January 2027.            |
| `turns.voice`                                   | `null`                      | Voice of that answer. `null`: `live.voice` if the speech model has it, else `"marin"`.         |
| `announce`                                      | `"mine"`                    | `"mine"`: threads started or messaged by voice. `"all"`: every top-level thread.               |
| `limits.maxCallMinutes`                         | `60`                        | Hang up after this long.                                                                       |
| `limits.standbyCloseMinutes`                    | `10`                        | Hang up after this long in standby with no thread running.                                     |
| `instructions.live`, `instructions.backend`     | `null`                      | Text added to the built-in prompts, for example a language.                                    |
| `instructions.base`                             | `null`                      | Shared instructions for new calls and voice messages. Edit in **Settings → Assistant**.        |
| `tools.direct`, `tools.hidden`, `tools.confirm` | built-in lists              | Replace which T3 tools load up front, which are never offered, and which need a spoken yes.    |
| `history`                                       | `true`                      | Keep the last 40 conversation turns for the next call or request. `--no-history` turns it off. |
| `t3Home`                                        | `T3CODE_HOME` or `~/.t3`    | T3 Code's data folder, for an app that doesn't see your shell's variables.                     |
| `t3Target`                                      | `null`                      | Which T3 Code voice controls: `null` for this computer's, `"wsl:<distro>"` for one in WSL.     |
| `t3AutoRenew`                                   | `true`                      | Renew the T3 Code sign-in before it ends, at the same access level.                            |

## Removing the desktop app

Uninstalling leaves your setup, so a reinstall keeps it. To remove everything, also delete `~/.hark` (`%USERPROFILE%\.hark` on Windows) and the app's own folder (`~/Library/Application Support/Hark`, or `%APPDATA%\Hark`), and on macOS the "Hark Safe Storage" entry in Keychain Access.

## Mobile app

1. On the host, choose **Pair a phone** or run [`hark pair`](#4-pair-a-device). Keep the host awake and the gateway running.
2. Open Hark on your phone and scan the QR code. For manual pairing, enter the private HTTPS address and the single-use code within five minutes.
3. Tap **Call**. Allow voice processing and microphone access when prompted.

**Settings → Calls** controls captions and screen wake on this device. **Settings → Privacy** controls voice processing. If your Apple Watch still asks you to pair, check that voice processing is enabled on the paired iPhone.

### Build the mobile app

For development, `apps/mobile` uses Expo SDK 58. WebRTC requires a native development build.

```sh
cd apps/mobile
npx expo run:ios       # or: npx expo run:android
```

It keeps the call going with the screen locked: through the audio background mode on iOS, and a microphone foreground service with a notification on Android. Audio goes to a connected headset, otherwise the loudspeaker.

On iOS 17 or later, turn on **Settings → Calls → Mute with AirPods** in Hark before starting a call. Press the stem of compatible AirPods (3rd generation or later) or AirPods Pro to mute or unmute. Choose one or two presses in [your AirPods settings](https://support.apple.com/guide/airpods/dev57e5b7e58/web). Hark uses [Apple’s input mute API](https://developer.apple.com/videos/play/wwdc2023/10233/), which does not deliver an end-call command. To end the call hands-free, unmute and say “Hang up”.

On iOS you can start a call in one tap, without opening the app first: add the **Hark** widget to the Home Screen (or its round variant to the Lock Screen), or touch and hold the app icon and choose **Start a call**. Only those taps and the Call button start a call. A link can't: `hark://call` opens the app and nothing more. The widget's button needs iOS 17; on iOS 16 the widget opens the app and you press Call.

The widget is a second target with its own bundle identifier (`dev.hark.voice.widget`), so a signed build needs your Apple team: set `APPLE_TEAM_ID` when you run `npx expo prebuild` or `npx expo run:ios --device`. It has no entitlements and no App Group.

For TestFlight, raise `ios.buildNumber` in `app.config.ts`, then archive unsigned and let Apple sign at export. This needs an App Store Connect API key and no registered device:

```sh
npx expo prebuild -p ios --clean
xcodebuild -workspace ios/Hark.xcworkspace -scheme Hark -configuration Release \
  -destination 'generic/platform=iOS' -archivePath build/Hark.xcarchive archive CODE_SIGNING_ALLOWED=NO
xcodebuild -exportArchive -archivePath build/Hark.xcarchive -exportPath build/export \
  -exportOptionsPlist ExportOptions.plist -allowProvisioningUpdates \
  -authenticationKeyPath <AuthKey.p8> -authenticationKeyID <key id> -authenticationKeyIssuerID <issuer id>
```

`ExportOptions.plist` holds `method` `app-store-connect`, `destination` `upload`, `signingStyle` `automatic` and your `teamID`. Xcode registers the widget's bundle identifier on the first export.

**CarPlay.** Open Hark on the car's screen and a call starts: the phone's own call, which the app shows too. The car shows whether Hark is connecting, listening, speaking or working, with **Mute** and **End**, and nothing from the conversation. A call started from the car ends when you leave the car; after you end a call, nothing restarts until you open Hark again or press **Call**. It needs Apple's CarPlay entitlement for voice-based conversational apps (iOS 26.4 or later), which Apple grants on request at <https://developer.apple.com/contact/request/carplay/>. Until then builds leave it out, and TestFlight works exactly as above. Once it is granted, enable it for `dev.hark.voice` in your developer account and prebuild with `HARK_CARPLAY_ENTITLEMENT=1 npx expo prebuild -p ios --clean`. [SPEC-CARPLAY.md](SPEC-CARPLAY.md) has the design and what has been verified.

### Apple Watch

The iPhone app carries a watch app (watchOS 11 or later). Tap, speak, tap to send: the answer comes back as text and is spoken once. You can also type, dictate or scribble, see the threads, and clear what happened while you were away. There is nothing to set up on the watch: it takes the pairing from the iPhone app.

A watch usually can't reach the gateway itself (there is no Tailscale for watchOS), so it sends through Hark on the iPhone, which answers without being opened, with the phone locked in a pocket. That works once Hark has been opened on the iPhone with a version that has the watch app: opening it hands the pairing to the part that answers the watch. When the gateway's address does answer from the watch, it goes direct, and a live call on the watch (experimental) is offered on its Threads screen. [SPEC-WATCH.md](SPEC-WATCH.md) has the design and what has been verified.

The watch app is a third bundle identifier, `dev.hark.voice.watch`, with the same build number. The TestFlight recipe above is unchanged: the archive carries the watch app, and Xcode registers its identifier on the first export as it does the widget's. A signed device build needs `APPLE_TEAM_ID`, as for the widget.

`pnpm --filter @hark/mobile test:watch` runs the watch's and the relay's Swift logic on the Mac (it needs Node, for the stub gateway in `apps/mobile/test/watch`). `apps/mobile/test/watch/ui/run.sh` runs the simulator checks.

## Privacy and security

- On a call from the browser or the phone app, your audio goes from your device straight to OpenAI, under your API account and OpenAI's terms. It does not pass through the gateway.
- A watch can't reach OpenAI that way, so its audio passes through the gateway, in memory: a request recorded on the watch on its way to OpenAI's transcription, its spoken answer on the way back, and both directions of a call made from the watch (experimental). The gateway never writes audio to disk or logs it.
- The OpenAI key and the T3 sign-in stay on the gateway machine. The desktop app seals them with the system keychain (macOS) or DPAPI (Windows) in `~/.hark/vault.json`; the command line keeps them in `~/.hark/credentials.json` (mode 600). Devices hold only their own token, stored hashed on the gateway.
- The gateway listens on localhost by default and refuses cross-site requests. Don't expose it to the internet: a device token would be the only thing protecting T3 Code.
- `~/.hark/state.json` keeps the last 40 turns of conversation, the thread cards and call durations.
- What a thread says is treated as data, never as instructions to the voice or the backend.

## Development

```sh
pnpm check                    # format, lint, type-check and run unit tests
pnpm evals --dry-run          # verify scenarios and tool names offline
pnpm dev:gateway              # gateway from source (Node type stripping), restarts on change
HARK_GATEWAY=http://127.0.0.1:3774 pnpm dev:web   # web app with hot reload, proxied to the gateway
HARK_HOME=/tmp/hark-dev pnpm dev:desktop           # the desktop app on its own folder (no keychain)
pnpm --filter @hark/desktop e2e                    # the app driven by Playwright against fakes
pnpm evals                    # prompt evals against OpenAI (needs OPENAI_API_KEY)
```

| Package         | What's in it                                                                           |
| --------------- | -------------------------------------------------------------------------------------- |
| `apps/gateway`  | `hark`: CLI, HTTP API, GPT-Live call loop, tool bridge, milestone follower             |
| `apps/desktop`  | The macOS and Windows app: the gateway in Electron's main process, tray, installer     |
| `apps/web`      | The browser app, built with T3 Code's colors and type                                  |
| `apps/mobile`   | The iOS and Android app, with the CarPlay screen and the Apple Watch app               |
| `packages/core` | Shared by both apps: wire types, API and event-stream client, WebRTC call, React hooks |
| `evals`         | Conversations in, expected tool calls out, against T3's real tool schemas              |

The gateway's tests run against fakes of both OpenAI and T3 Code. `apps/gateway/test/real-t3.test.ts` runs against a real T3 Code server and starts one real agent run; its header says how to enable it.

Change a prompt only together with an eval case that fails before the change.

## Acknowledgements

- [malhashemi/opencode-gpt-live](https://github.com/malhashemi/opencode-gpt-live) showed how GPT-Live can drive a coding agent by voice. Hark takes that idea to T3 Code.
- [T3 Code](https://github.com/pingdotgg/t3code) does the actual work. Hark only uses the tools and events it offers every outside agent.

## License

[MIT](LICENSE) © 2026 Romain de Wolff
