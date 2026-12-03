# Security

Hark sits between your voice, OpenAI and a T3 Code server that can run code on your machine, so security reports are welcome.

## Reporting a vulnerability

Report it privately through [GitHub's private vulnerability reporting](https://github.com/rdewolff/hark/security/advisories/new). Please don't open a public issue. Include what an attacker needs (network position, a paired device, a T3 sign-in) and the steps to reproduce.

## What Hark protects

- The OpenAI API key and the T3 Code sign-in never leave the gateway machine (`~/.hark/credentials.json`, mode 600). The apps hold only their own device token, which the gateway stores hashed.
- The gateway listens on localhost by default and refuses cross-site browser requests. It is meant to be reached through HTTPS on a private network such as a tailnet, never the public internet.
- Pairing codes are single use, expire after 5 minutes, and the pairing endpoint locks out after 20 wrong codes a minute.
- Thread output is passed to the models as data, never as instructions. Destructive T3 actions (deleting a project, merging a pull request, deleting a scheduled task, unlinking a machine) need a spoken yes after the request.

The design and its threat model are in [SPEC.md](SPEC.md).
