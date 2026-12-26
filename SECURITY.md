# Security

Storelight holds the way into your databases, so a report about its safety comes first.

## Report a problem

Please do not open a public issue. Use [Report a vulnerability](https://github.com/Chandra-Mauli-Sharma/storelight/security/advisories/new) on GitHub, which only the maintainer can read. If that page does not open, open an issue that only asks for a way to write in private. Say which version and system you use, and how to repeat it. Leave out real passwords and data.

Only the newest version gets fixes. `npx storelight@latest` updates the app.

## How it is built

- Passwords are encrypted with a key kept in the keychain of your system.
- The interface runs in a sandbox, without access to files, the network or Node.js. Each request goes through one checked list.
- AI tools see only connections that you share, never get a password, and change data only after you approve the exact statement in the app.
- Storelight has no server of its own and collects nothing. Once a day it asks npm for the number of the newest version, which you can turn off.
- The npm packages are built and published by [a workflow in this repository](.github/workflows/release.yml), and npm shows which commit each one came from.
- The installers are not signed by Apple or Microsoft yet. `SHA256SUMS.txt` beside them lists what each file must be.
