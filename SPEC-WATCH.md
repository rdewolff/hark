# Hark for Apple Watch

Spec v1.0 · 2026-12-09 · implemented on the `apple-watch` branch (see §0) · companion to [SPEC.md](SPEC.md), which stays the reference for the gateway. The gateway's side of this document, turns and relay calls, is SPEC.md §5.9 and §5.10. Same naming policy as SPEC.md: "Hark" is unofficial and not affiliated with T3 Tools.

Talk to T3 Code from the wrist. The main mode is voice messages: tap, speak, tap to send; the answer comes back as text and is spoken once. It works with the iPhone locked in a pocket. The second mode, a live call on the watch, is experimental and needs the gateway to be reachable from the watch itself.

---

## 0. Status

Mode 1, voice messages, is built and verified as below. Mode 2, the live call, comes in its own commit (§8).

### 0.1 What was verified, and how

"Mac" means macOS 27.2 on Apple silicon with Xcode 27.2 (iOS and watchOS 27.2 SDKs). The simulators were made for this work: "Hark-W iPhone" (iPhone 17 Pro, iOS 27.2) and "Hark-W Watch" (Apple Watch Series 12, 46 mm, watchOS 27.2), paired with `xcrun simctl pair`, and "Hark-W Watch 40" (SE 3, 40 mm) and "Hark-W Watch 49" (Ultra 4, 49 mm) for sizes. Builds are Release, from `npx expo prebuild -p ios --clean` and `xcodebuild` with simulator signing. The gateway was the stub of §13 over HTTPS, its throwaway root certificate in each simulator's keychain; nothing touched `~/.hark` or ports 3773 and 3774.

| Part                                                        | Verified by                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Build                                                       | Prebuild adds the `HarkWatch` target (watchOS 11.0, `WKCompanionAppBundleIdentifier` `dev.hark.voice`), embedded in the app under `Watch/`; the Release build for the iOS simulator has no warning from the new Swift; the watch sources also type-check for a device (`arm64_32`), where the simulator-only switches do not exist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Message schema and relay (`swift test`, 25 tests)           | Every message survives the trip and another version is refused. The assembler takes parts in any order, ignores repeats, and lets a queued file complete the voice. The relay refuses without a pairing; builds the three gateway requests (token, JSON or the recording with its content type, `?speak=0`); waits for every part of a recording and refuses past 2 MB; never runs an id twice; takes a turn's audio out of its JSON and sends it after the text in parts of 40 KB (a 10-second MP3 at 128 kbit/s: four); queues what the watch does not take; answers polls; forgets after 10 minutes; holds its background task while busy.                                                                                                                                                                                                                                                                                                                                                                                        |
| The watch and the iPhone together (`swift test`, 11 tests)  | The watch's `GatewayService` and the iPhone's `RelayEngine` joined the way WatchConnectivity joins them, by dictionaries: the state and a 100 KB recording through the iPhone, the voice following the text; not paired, iPhone unreachable and the gateway's own errors; a request lost to an iPhone app restart; an answer queued while the watch app was away, shown at the next launch; a part lost on the way, recovered by the watch's poll; an unacknowledged request waited for and never run twice; a direct request that cannot connect, sent through the iPhone.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Direct path and wording (`swift test`, 18 tests)            | The watch's HTTP client against the stub: health, then direct; typed and recorded turns with the 10-second reply decoded; `no_speech`, `t3_auth_expired` and a revoked token worded; Mark as read; a watch the gateway refuses goes through the iPhone, only the health check tried directly. A test reads `packages/core/src/{messages,react,labels}.ts` and finds every text the watch shares with the phone there, word for word.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| The gateway's real implementation (opt-in, 3 tests)         | The `gateway-watch` branch at 03b1aef, run from its worktree with its fake OpenAI and fake T3 Code: the watch direct (state, typed and recorded turns, clearing the inbox), the relay's three requests (`speak=0` included), and a recording with nothing heard (`no_speech`) were answered as the contract says.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Simulators, end to end (`apps/mobile/test/watch/ui/run.sh`) | One run, all passed. The iPhone app paired through its own pairing screen; the watch took the address and token by application context, its health check answered, and it read the state directly. A typed and a recorded message directly (user agent `HarkWatch/3` at the stub). A typed message, and a 24-second recording (105 KB, three parts), through the iPhone (`HarkRelay/3`), the 10-second spoken reply arriving after its text and playing. Stop and Replay. Threads: the inbox, Mark as read (`DELETE /v1/inbox`), the cards. Nothing heard (Talk again), T3 Code sign-in expired (no Try again), no OpenAI key, gateway unreachable. The iPhone app stopped (`simctl terminate`): WatchConnectivity started it in the background and the relay answered from its Keychain copy. The microphone refused (`simctl privacy revoke`). Hark unpaired on the iPhone: the watch said "Open Hark on your iPhone and pair it."; paired again: the watch took the new pairing. The iPhone shut down: "Can't reach your iPhone". |
| Sizes                                                       | Every screen (idle, recording, reply, Threads, a problem) on the 40 mm and 49 mm watches, and on the 40 mm at the largest accessibility text size. The last layout change (a smaller ring at accessibility text sizes) came after the end-to-end run and was checked with this one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

In the simulator runs the recording came from the watch app's simulator-only stand-in for the microphone (`-HarkSampleRecording <file>`, under `#if targetEnvironment(simulator)`), an AAC file made with `say`: the Mac's microphone was never opened. The spoken reply was real speech (`say` and `lame`, 128 kbit/s); the stub's own silent MP3 compresses to almost nothing in WatchConnectivity and says nothing about sizes.

What the runs found, and what changed:

- Mid-answer, WatchConnectivity on the iPhone reported the watch app as not installed for a moment, and the relay skipped its queued fallback; the voice never came. The relay now queues on any active session, the watch asks again for a voice that stops arriving, and after 25 seconds it says the reply itself.
- The state arriving while the text entry was open closed it: the toolbar's icon followed the inbox. The toolbar no longer depends on refreshed data.
- With the iPhone shut down, the simulator's WatchConnectivity still called the iPhone reachable, and `sendMessage` called neither handler. Each message now gives up after 10 seconds; a request without an acknowledgement is settled by a poll (§6).
- Built with `CODE_SIGNING_ALLOWED=NO`, the simulator app has no entitlements, and Keychain writes fail silently (expo-secure-store's too), so nothing survives a relaunch. Simulator runs use simulator signing; `run.sh` says so.

### 0.2 Still needs a person and a real watch

| Check                                                                                                                                                                                                                   | Why it was not run                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Recording with the watch's microphone; the voice through its speaker; the watch's own voice in French                                                                                                                   | Needs a watch. The simulator runs used a sample and never opened the Mac's microphone. |
| WatchConnectivity between devices: 40 KB parts of real audio over Bluetooth, the time they take, the iPhone app started in the background with the phone locked in a pocket, iOS's background time for a 40-second turn | Simulators have no Bluetooth and no lock, and do not enforce background limits.        |
| A watch connected to its iPhone reaching the gateway through the phone's Tailscale                                                                                                                                      | Needs a watch and a tailnet (§11).                                                     |
| A lowered wrist during a direct turn                                                                                                                                                                                    | Needs a watch.                                                                         |
| TestFlight with the watch app's bundle identifier                                                                                                                                                                       | Needs the owner's App Store Connect key.                                               |
| A turn with real OpenAI transcription and voice                                                                                                                                                                         | Would bill; the gateway branch's fakes stood in.                                       |

### 0.3 Choices made here

- `UIBackgroundModes: [audio]` rather than `WKBackgroundModes` (§2).
- The relay's pod is `HarkWatchRelay` (its JavaScript name stays `HarkWatch`): a pod and a watch app target both named `HarkWatch` made `-scheme HarkWatch` ambiguous.
- The watch uses the iPhone's token (W4) and keeps it nowhere but WatchConnectivity's context (§9).
- With no audio, or audio it cannot play, the watch says the reply itself (§7).
- Try again only when a message provably did not reach the gateway (W8).
- No complication (§11).

---

## 1. Decisions

| #   | Decision                                                                                                                                   | Reason                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1  | Voice messages are the main mode: one recording in, one short answer out (`POST /v1/turns`)                                                | watchOS has no WebRTC, and a call needs the gateway reachable from the watch, which the usual Tailscale setup does not give (§2). A message needs neither, and the iPhone can carry it.                                                         |
| W2  | The watch reaches the gateway directly when `GET /v1/health` answers from it, otherwise through the iPhone                                 | Some setups give the watch a route (a public address, or the watch on the same network as an unprotected gateway); most do not. Asking costs one request, remembered for a while.                                                               |
| W3  | The relay on the iPhone is native Swift in a local Expo module (`modules/hark-watch`) and needs no JavaScript                              | WatchConnectivity launches the iPhone app in the background with no window scene, and Expo 58 starts React Native from the scene delegate, so JavaScript is not running when the watch asks.                                                    |
| W4  | The watch uses the iPhone's pairing (address and device token), handed over by application context                                         | The watch is part of the phone for the gateway: one device to revoke, nothing to pair on a screen without a camera or keyboard. Unpairing the phone takes the watch's access away with it.                                                      |
| W5  | Every message is answered at once with an acknowledgement; the answer comes back in messages of its own, or queued when the watch has gone | A turn takes up to about 40 seconds, longer than a WatchConnectivity reply should be held, and the watch app can be suspended in between. A queued answer is shown the next time the app runs.                                                  |
| W6  | Anything over 40 KB travels in parts                                                                                                       | WatchConnectivity refuses messages much over 64 KB. A typical recording (a few seconds of AAC at 24 kbit/s) fits one message; a minute takes five; a spoken reply takes three to five.                                                          |
| W7  | The live call relays PCM over plain HTTPS: a long `GET` for the voice and events, short `POST`s for the microphone                         | watchOS lets an ordinary app use HTTP and HTTPS through URLSession and nothing lower (Apple TN3135): no WebSocket, no WebRTC. The gateway speaks GPT-Live's WebSocket for it (SPEC.md §5.10).                                                   |
| W8  | A message is sent again only when it provably never reached the gateway                                                                    | A message can start work in T3 Code. "Try again" is offered when nothing left the watch or the iPhone (no connection was made), or when the gateway refused before acting (`no_speech`, `openai_quota`); otherwise the watch points to Threads. |

---

## 2. What the analysis found

Checked on this Mac on 2026-12-09 (Xcode 27.2, watchOS 27.2 SDK and simulator runtime 24S118) or read in the SDK and in `node_modules`.

| Finding                                                                                                                                                                                                                                                                                                            | Consequence                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| watchOS has no WebRTC and no Speech framework. It has AVFAudio (`AVAudioEngine`, `AVAudioRecorder`, `AVAudioPlayer`, `AVSpeechSynthesizer`), `.playAndRecord` with `.voiceChat`, `setVoiceProcessingEnabled` (watchOS 6), WatchConnectivity, WidgetKit, AppIntents and NaturalLanguage.                            | Recording, playback and speech are local; transcription happens at the gateway.                                                                                                       |
| Apple TN3135: every app may use HTTP and HTTPS through URLSession; WebSockets, stream tasks and the Network framework only while streaming audio or in a CallKit call, and the simulator does not enforce it.                                                                                                      | Everything the watch sends is a plain request (W7). A simulator run cannot prove the rule is respected; the code simply never uses anything else.                                     |
| There is no Tailscale for watchOS, and Tailscale's staff say third-party VPNs are not supported there.                                                                                                                                                                                                             | With the README's setup the watch cannot reach the gateway; it goes through the iPhone (W2). Whether a watch connected to its iPhone gets the phone's tailnet route is unknown (§11). |
| Expo 58 starts React Native from `ExpoAppSceneDelegate.scene(_:willConnectTo:)`; a background launch has no scene. App delegate subscribers do get `application(_:didFinishLaunchingWithOptions:)`.                                                                                                                | The relay starts from a subscriber and is native (W3).                                                                                                                                |
| Xcode's Info.plist key catalog lists `WKBackgroundModes` values `workout-processing`, `self-care`, `mindfulness`, `physical-therapy`, `alarm`, `underwater-depth`: no `audio`. Background audio on watchOS is `UIBackgroundModes` → `audio`.                                                                       | The watch app declares `UIBackgroundModes: [audio]`.                                                                                                                                  |
| `@bacons/apple-targets` 5.0.0 supports `type: "watch"`: a single-target watch app (`com.apple.product-type.application`, `SDKROOT = watchos`) embedded in the iPhone app ("Embed Watch Content"), `WKCompanionAppBundleIdentifier` set to the app's, the target folder a synchronized group, default watchOS 11.0. | The watch app is `targets/watch`, like the widget. A file shared with the relay is a symbolic link in it (§3).                                                                        |
| WatchConnectivity checks a message's size before sending it (`WCIsSizeAcceptableForType`) and compresses the payload: the simulator sent a 40 KB part of silent MP3 as 257 bytes, and a real spoken reply's parts at their full size.                                                                              | Parts are 40 KB of raw data (W6). Size tests use real speech, not silence.                                                                                                            |
| On the iPhone, `isReachable` is true only while the watch app is in front, and `isWatchAppInstalled` can read false for a moment while the watch refreshes its app list (seen in the simulator, mid-answer).                                                                                                       | The relay queues what it cannot send at once, whatever `isWatchAppInstalled` says, and the watch asks again for a spoken reply that stops arriving.                                   |

---

## 3. Architecture

```mermaid
flowchart LR
  subgraph Watch["Apple Watch"]
    ui["SwiftUI: Talk, Threads, Call"]
    svc["GatewayService: direct or through the iPhone"]
  end
  subgraph Phone["iPhone, Hark app"]
    relay["WatchRelay (native, no JavaScript)"]
    js["React Native app"]
  end
  gw["hark serve"]
  ui --> svc
  svc -->|"HTTPS when /v1/health answers"| gw
  svc <-->|"WatchConnectivity messages"| relay
  js -->|"setPairing / clearPairing"| relay
  relay -->|"HTTPS with the phone's pairing"| gw
  relay -.->|"application context: address and token"| svc
```

| Where                                     | What                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/mobile/targets/watch`               | The watch app, added to the generated Xcode project by `@bacons/apple-targets` (`type: "watch"`, bundle identifier `dev.hark.voice.watch`, watchOS 11.0). SwiftUI screens, `AppModel`, `PhoneLink` (WatchConnectivity), the recorder and the reply player.                                                       |
| `apps/mobile/targets/watch/Core`          | Logic with Foundation only, so it runs on the Mac in tests: wire types, wording, the HTTP client, the transport choice, `GatewayService`. `WatchLink.swift` is a symbolic link to the relay's copy, so both apps compile one file.                                                                               |
| `apps/mobile/modules/hark-watch`          | The relay: a local Expo module (pod `HarkWatchRelay`, JavaScript name `HarkWatch`). `HarkWatchAppDelegate` activates WatchConnectivity at launch; `WatchRelay` keeps a Keychain copy of the pairing, answers the watch, runs the gateway requests with a background task, and hands out the application context. |
| `apps/mobile/modules/hark-watch/ios/Core` | `WatchLink.swift` (the message schema, §6) and `RelayEngine.swift` (the relay's logic, without WatchConnectivity or UIKit).                                                                                                                                                                                      |
| `apps/mobile/src/watch.ts`                | `shareWithWatch(pairing)`, called where `App.tsx` loads and saves the pairing; a no-op on Android and wherever the module is absent.                                                                                                                                                                             |
| `apps/mobile/test/watch`                  | The Swift tests (`Package.swift`, linking the two `Core` folders), the contract stub, the certificate script and the simulator UI tests (§13).                                                                                                                                                                   |

---

## 4. Direct or through the iPhone

`TransportChooser` decides per pairing address:

1. No pairing on the watch yet: through the iPhone (it answers "not paired" if it has none either).
2. The first time: `GET {address}/v1/health` from the watch, 3-second timeout. A `200 { ok: true }` means direct. The answer's `host` also says who runs the gateway, which picks the wording (§7).
3. The answer is remembered, 5 minutes for direct and 1 minute for through-the-iPhone. Past that, the last answer is used at once and checked again in the background, so a request never waits on the check twice.
4. A direct request that fails before reaching the gateway (no connection, DNS, TLS) switches to the iPhone at once, and the same request goes through it. A state or inbox request that got no answer at all goes through the iPhone too: repeating it changes nothing. A turn that may have reached the gateway is never sent twice.

The live call is offered only while the last answer is "direct".

---

## 5. The relay on the iPhone

- **Start.** `HarkWatchAppDelegate.application(_:didFinishLaunchingWithOptions:)` reads the Keychain copy and activates `WCSession`, so a message that launched the app is answered.
- **Pairing.** `setPairing(baseUrl, token)` and `clearPairing()` from JavaScript, on load and on every change. The module writes its own Keychain item (generic password, service `dev.hark.voice.watch-relay`, `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`), because the relay runs without JavaScript and with the phone locked. Before the first unlock after a restart it cannot be read; the relay tries again on the next message.
- **Application context.** `{ v: 1, pairing: { baseUrl, token } }`, or `{ v: 1 }` once unpaired, sent when it differs from the last one sent and again when a watch app is installed or another watch is paired.
- **Requests.** Only three: `GET /v1/state`, `POST /v1/turns` (typed: JSON `{ text, speak: true }`; recorded: the recording's bytes with its content type, `?speak=0` when the watch asks for no voice), `DELETE /v1/inbox`. An ephemeral URLSession (no cache, no cookies), user agent `HarkRelay/<build>`, timeouts 75 seconds for a turn and 20 for the others. A request that got no answer becomes a gateway-style `network` error with `neverSent` (W8).
- **Background time.** A background task is held from the first request to the last delivery. A turn that outlasts it is suspended with the app; if its connection survives until the app runs again (the watch's next poll wakes it), the answer still goes out, otherwise the watch hears that the gateway could not be reached.
- **Never twice.** A request id seen before is not run again; its answer is sent again.
- **Delivery.** Answers go as messages while the watch takes them. What is left when it stops (or when its app is not running) is queued: the messages with `transferUserInfo`, in order, and the spoken reply with `transferFile`. Answers are kept 10 minutes, for polls and for a request sent again; within that time an id is answered from memory and never run twice. A message the watch does not acknowledge within 15 seconds counts as not delivered (WatchConnectivity has been seen to call neither of its handlers).

---

## 6. WatchConnectivity messages

Defined once, in `WatchLink.swift`. Every dictionary carries `v: 1`; a message of another version is refused with `version`, so an iPhone app and a watch app of different builds say so instead of misreading each other.

| Direction      | `op`      | Fields                                                                                                | Sent with                              | Answer                                                                     |
| -------------- | --------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------- | -------------------------------------------------------------------------- |
| watch → iPhone | `upload`  | `id`, `index`, `data` (≤ 40 KB of the recording)                                                      | `sendMessage`, before the request      | `accepted`, or `refused: malformed` past 2 MB                              |
| watch → iPhone | `request` | `id`, `route` (`state`, `turn`, `clearInbox`), `text?`, `mime?`, `uploadParts`, `speak`               | `sendMessage`                          | `accepted`, or `refused`: `unpaired`, `incomplete`, `malformed`, `version` |
| watch → iPhone | `poll`    | `id`                                                                                                  | `sendMessage`, every 8 s while waiting | `pending`: `working`, `sent` (and sent again now), `unknown`               |
| iPhone → watch | `result`  | `id`, `status` (0: no answer), `body?` (inline when ≤ 40 KB), `bodyParts`, `audioParts`, `audioMime?` | `sendMessage`, else `transferUserInfo` | `{}` (received)                                                            |
| iPhone → watch | `part`    | `id`, `kind` (`body`, `audio`), `index`, `data` (≤ 40 KB)                                             | `sendMessage`, else `transferUserInfo` | `{}`                                                                       |
| iPhone → watch | file      | metadata `{ v, op: "audioFile", id, mime }`, the spoken reply                                         | `transferFile`, when queued            | —                                                                          |
| iPhone → watch | context   | `{ v, pairing?: { baseUrl, token } }`                                                                 | `updateApplicationContext`             | —                                                                          |

The body is the gateway's JSON exactly as it answered, except for a turn's spoken reply: the relay takes `audio.base64` out (the field becomes `null`), sends the bytes as `audio` parts after the text, and keeps `audio.mime` as `audioMime`. The text arrives first and the audio does not grow by a third. `LinkAssembler` on the watch puts an answer together whatever order its parts arrive in, and ignores repeats.

A turn through the iPhone: `upload` × n, `request`, then the iPhone answers `accepted`; meanwhile the watch polls every 8 seconds (which also gives the iPhone app time to keep working), up to 90 seconds; `result` and its parts arrive; the watch shows the text and plays the voice when it is complete. A voice that stops arriving is asked after every 4 seconds for 25; then the watch says the reply itself. A queued answer is shown at the next launch if it answers the last message sent, less than 30 minutes ago.

Each message to the iPhone is given 15 seconds to be acknowledged. A request that gets no acknowledgement may still have arrived, so the watch waits for its answer anyway and lets its first poll decide: `unknown` means it never got there ("Can't reach your iPhone", and Try again sends it under the same id). The same holds for a request that timed out once and is sent again: the iPhone recognizes the id and answers from memory.

---

## 7. Screens

All on the app's dark screen (#0a0a0a), primary #346bf1, the ring mark as `targets/widget/CallWidget.swift` draws it. Every control has an accessibility label; text scales with the watch's text size and every screen scrolls.

| Screen    | Shows                                                                                                                                                                                                                                                                   |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Talk      | The ring with a microphone, as large as the watch allows, and one line under it: what needs attention, "N updates while you were away" (opens Threads), or "Tap to talk". Bottom corners: type or dictate (system text entry with dictation and Scribble), and Threads. |
| Recording | The ring fills towards the one-minute limit, the elapsed time in it, a halo that follows the voice; "Tap to send"; Cancel. At 60 seconds it stops and sends by itself.                                                                                                  |
| Waiting   | "Sending" while the recording travels, then "Working in T3 Code" (`PHASE_LABEL.working`).                                                                                                                                                                               |
| Reply     | Stop or Replay first, so the voice can be stopped without scrolling; the user's words in small type; the reply; Talk. The voice plays once, with a haptic when the reply arrives. "Voice on its way" while the spoken reply follows through the iPhone.                 |
| Threads   | "While you were away" with Mark as read (`DELETE /v1/inbox`), then the cards: status dot and label (`STATUS_LABEL`), title, project and age (`relativeTime`).                                                                                                           |
| Problem   | One sentence and the way out: Try again (only when safe, W8), Talk again (nothing was heard), Threads (an answer that never came), OK.                                                                                                                                  |

Words, by state. Where the phone says the same thing, the text is `packages/core`'s, word for word, for the audience the gateway's `host` gives (`cli` for `hark serve`, `app-remote` for the desktop app); a test compares them.

| State                             | Watch says                                                                                                                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hark on the iPhone not paired     | "Open Hark on your iPhone and pair it." with Check again                                                                                                                                     |
| iPhone not reachable              | "Can't reach your iPhone. Keep it nearby and open Hark on it, then try again." (also what a never-opened iPhone app gives)                                                                   |
| Gateway unreachable               | messages.ts `network`: "Can't reach the Hark gateway. Check that `hark serve` is running and this device can reach it." / "Can't reach Hark on the computer. Check that Hark is open there." |
| T3 Code sign-in expired           | messages.ts `t3_auth_expired`                                                                                                                                                                |
| No OpenAI key                     | `SETUP_NOTICES.noKey` from the state, messages.ts `openai_auth` from a turn                                                                                                                  |
| Not signed in to T3 Code          | `SETUP_NOTICES.notSignedIn`                                                                                                                                                                  |
| Pairing revoked (401)             | "Hark on your iPhone is no longer paired. Pair it again with a code from `hark pair`." / "… from Hark on the computer." (the phone's text, with the iPhone as the device)                    |
| Microphone refused                | "Hark isn't allowed to use the microphone. Turn it on in Settings on this watch, under Privacy & Security."                                                                                  |
| Nothing heard (`no_speech`)       | "Hark didn't catch any words. Hold your watch closer and try again." with Talk again                                                                                                         |
| OpenAI failed (`turn_failed`)     | "OpenAI couldn't answer this time. Try again in a moment."                                                                                                                                   |
| No answer in 90 seconds           | "No answer came back. Check Threads to see what happened."                                                                                                                                   |
| The iPhone lost the request       | "Your iPhone lost this message. Check Threads to see what happened."                                                                                                                         |
| The two apps are different builds | "Hark on your iPhone and on this watch don't match. Update both, then try again."                                                                                                            |

The spoken reply: the gateway's audio when it sends some, played by its `mime` (MP3 today; WAV or AAC play too). OpenAI retires every model of its speech endpoint on 2027-01-06, and from then the gateway sends `audio: null` on every turn. Without audio the watch speaks `reply` itself with `AVSpeechSynthesizer`, in the voice of the language NaturalLanguage finds in the reply (the owner speaks French and English), falling back to the watch's language.

## 8. The live call (experimental)

Mode 2 comes in its own commit.

---

## 9. Security

| Question                             | Answer                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where the token lives on the iPhone  | In expo-secure-store as before, and in the relay's own Keychain item (after first unlock, this device only, not in backups). WatchConnectivity also keeps the last application context it sent, which holds it, inside the app's container.                                                                                                                 |
| Where the token lives on the watch   | Only in WatchConnectivity's copy of the last application context received, inside the watch app's container, under the watch's data protection. The app writes it nowhere else and never logs it.                                                                                                                                                           |
| What unpairing does                  | The phone app deletes its pairing and calls `clearPairing`: the relay deletes its Keychain item and sends a context without the pairing, which replaces the watch's copy. The watch then empties its threads, inbox and reply and shows "Open Hark on your iPhone and pair it." A revoked token (`hark revoke`) fails on the watch as it does on the phone. |
| Where a recording goes               | Recorded to a temporary file on the watch (AVAudioRecorder needs one), read, and deleted. Through the iPhone it travels in WatchConnectivity messages and stays in the relay's memory until it is posted; the gateway keeps it in memory only (SPEC.md §5.9). Direct, it goes from the watch's memory to the gateway.                                       |
| Where a reply goes                   | In memory on the watch. A spoken reply queued for a watch that was away is a temporary file on the iPhone until the transfer ends, then a file the watch reads at once.                                                                                                                                                                                     |
| What the watch can ask of the iPhone | Three requests (state, a turn, clearing the inbox), nothing else. The relay builds the gateway request itself; the watch never names a path.                                                                                                                                                                                                                |
| A message sent twice                 | The relay never runs one request id twice, and the watch sends a message again only when it provably never reached the gateway (W8).                                                                                                                                                                                                                        |
| The simulator-only switches          | `-HarkSampleRecording <file>` (a recording that stands in for the microphone) and `-HarkTestBaseUrl`/`-HarkTestToken` (a pairing given at launch) exist only under `#if targetEnvironment(simulator)`: a device build has neither.                                                                                                                          |

---

## 10. Known limits

- **Through the iPhone needs the iPhone.** WatchConnectivity needs the phone nearby (Bluetooth) or both on Wi-Fi it can use. Without it, messages fail with "Can't reach your iPhone"; there is no queue of unsent messages on the watch.
- **iOS background time.** A turn of 40 seconds may outlast the background time iOS gives the relay. The watch's polls wake the app; a connection that did not survive is reported as a gateway that could not be reached, and the user checks Threads.
- **A direct turn and a lowered wrist.** The watch asks for time to finish (`performExpiringActivity`); if watchOS suspends the app anyway, the direct request may be lost, and with it the reply (the gateway has no route to fetch a past turn's answer).
- **One device.** The watch is the phone for the gateway: same device, same token, same confirm-gate history.
- **No complication** yet (§11).

---

## 11. Open questions for the owner

1. Does a watch connected to its iPhone reach a tailnet address through the phone's Tailscale (the companion proxy)? If it does, the direct path, and the live call, work with the README's setup. Needs a real watch.
2. Should the gateway keep the answer of the last turn per device for a minute, with a route to fetch it? It would recover a reply lost to a suspended app (§10) without ever running a turn twice. It would be a change to the contract.
3. A complication (`watch-widget`) that opens the app was left out; it is a small target if wanted.

---

## 12. Alternatives rejected

| Alternative                                               | Why not                                                                                                                                                                  |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The relay in JavaScript (a headless task)                 | JavaScript does not run when WatchConnectivity launches the app (§2).                                                                                                    |
| A background URLSession on the iPhone for the turn        | Transfers started in the background are discretionary: iOS may run them much later.                                                                                      |
| `transferFile` for every recording and every spoken reply | Queued transfers have no timing promise; a reply the user waits for should arrive as messages while the watch app is in front. Files remain the fallback when it is not. |
| A Keychain copy of the token on the watch                 | WatchConnectivity keeps the context anyway; a second copy would be one more place to clear on unpair.                                                                    |
| A token of its own for the watch                          | The watch has no camera or keyboard to pair with, and a second device would need the gateway's pairing flow on the watch. The phone's pairing is the user's intent.      |
| WebRTC on the watch, or a WebSocket                       | Neither exists for an ordinary watchOS app (§2).                                                                                                                         |

---

## 13. Tests

- `pnpm --filter @hark/mobile test:watch` (`swift test` in `apps/mobile/test/watch`, on the Mac, with Node on `PATH`): the message schema and assembler, the relay engine with a fake gateway and a fake WatchConnectivity, the watch's service and the relay engine joined by a fake WatchConnectivity, the direct path against the stub gateway over HTTP, the transport choice, the wire types and the wording (compared with `packages/core`).
- `apps/mobile/test/watch/stub-gateway.mjs`: the contract, canned (`--tls` for HTTPS, `--reply-audio` for a real MP3), steered through `/__stub/scenario` and read through `/__stub/log`.
- `apps/mobile/test/watch/ui/run.sh`: the simulator checks of §0, with `HarkUITests.xcodeproj` (UI tests that drive the installed apps by bundle identifier).
