# Security

Hark sits between your voice, OpenAI and a T3 Code server that can run code on your machine, so security reports are welcome.

## Reporting a vulnerability

Report it privately through [GitHub's private vulnerability reporting](https://github.com/rdewolff/hark/security/advisories/new). Please don't open a public issue. Include what an attacker needs (network position, a paired device, a T3 sign-in) and the steps to reproduce.

## What Hark protects

- The OpenAI API key and the T3 Code sign-in never leave the gateway machine. The desktop app seals them with Electron `safeStorage` in `~/.hark/vault.json` (on macOS a login-keychain key tied to the signed app; on Windows DPAPI for the account, which stops a plain read of the file but not another program of the same user). The command line keeps them in `~/.hark/credentials.json` (mode 600). The apps hold only their own device token, which the gateway stores hashed.
- Every paired device can read and replace the shared custom base prompt through `/v1/base-prompt`. It applies to future calls and voice messages across devices and is sent to OpenAI with the built-in instructions. Only pair trusted devices and keep secrets out of this prompt. The endpoint never returns other settings. Voice edits use the normal confirmation gate. Direct edits on a paired device take effect when saved.
- The desktop app's window reaches the gateway in-process through the `hark-app://app` scheme. Only that handler marks a request trusted; nothing sent over TCP can. Trusted requests need no device token, and they alone reach the admin routes (`/v1/admin/*`: sign-in, keys, pairing codes, devices, settings, Tailscale). Everyone else, a paired device included, gets 404 there.
- The app's window is sandboxed with context isolation, never navigates away from the app, opens links in the default browser, and uses the microphone for its own page only. The packaged app's fuses turn off running it as Node, `NODE_OPTIONS` and the inspector, and check the integrity of its asar: another program cannot run code as the app to read the sealed key.
- The app runs `t3`, `tailscale`, `wsl.exe` and `launchctl` by absolute path, without a shell (one `cmd.exe` line for T3 Code's Windows launcher, with a checked path and constant arguments). Changing Tailscale Serve, the README's LaunchAgent or another running gateway happens only on a click, after the exact command is shown.
- The gateway listens on localhost by default and refuses cross-site browser requests. It is meant to be reached through HTTPS on a private network such as a tailnet, never the public internet.
- Pairing codes are single use, expire after 5 minutes, and the pairing endpoint locks out after 20 wrong codes a minute.
- Thread output is passed to the models as data, never as instructions. Destructive T3 actions (deleting a project, merging a pull request, deleting a scheduled task, unlinking a machine) need the user's yes after the request: in a call, once the voice has asked; without a call, in a request that answers the question the user was shown, by naming the reply that asked it. The model cannot give it.

The design and its threat model are in [SPEC.md](SPEC.md), and the desktop app's in [SPEC-DESKTOP.md §13](SPEC-DESKTOP.md#13-security).
