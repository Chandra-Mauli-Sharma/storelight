# Developing Storelight

## Run and test

Needs Node 22.12 or later. Docker is needed only for the integration and end-to-end tests.

```sh
npm install
npm run dev                # start the app with live reload
npm run typecheck
npm test                   # unit tests
npm run db:up              # throwaway databases on ports 33061, 33062, 54321, 14331, 27018, 27019, 63791 and 63792
npm run test:integration
npm run test:e2e           # drives the real app
npm run db:down
```

`src/core` holds the database code and does not depend on Electron. SQLite runs in a process of its own (`src/core/sqliteHost.ts`), because that is the only way to stop a long query. DuckDB has one process for each open file (`src/core/duckdbHost.ts`), because only one may write to it. Its library is compiled for each system: `build/duckdb.mjs` fetches the right one when the app is packed. `src/main` is the app process: storage, dialogs and the request handlers. `src/renderer` is the interface. `src/shared` is used by both sides. `src/mcp` holds the tools that AI clients see, and `src/main/ai.ts` decides what they may do. The interface has no direct access to Node, files or the network. Every request goes through `src/main/handlers.ts`.

`src/server` is the server for teams, which runs without Electron on the same `src/core`. `web/team` is its page: the interface of the app, with `web/team/bridge.ts` sending each request to the server. `src/server/calls.ts` lists what a browser may ask for, and refuses the rest. `npm run build:server && node out/server/start.mjs` starts it.

## Package for macOS

```sh
npm run package:mac        # writes release/Storelight-<version>-arm64-mac.zip
```

To share the app without a security warning, it must be signed with an Apple Developer ID and notarized. On a Mac, set `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`, then run the same command.

A build made on Linux is unsigned, and Apple Silicon refuses to run unsigned apps. Sign it with `rcodesign sign "Storelight.app"` or build on a Mac.

## Package for every system

```sh
npm run package            # builds the apps for macOS, Windows and Linux into release/
node npm/build.mjs         # writes the npm packages to release/npm
```

Sign the two Mac apps before the second step. `npx storelight@latest` then installs, updates and opens the app. A small package picks one of six others, so only the app for that computer is downloaded. macOS and Windows warn about files from a browser, and npm does not mark its files as such. The packages are marked private, so they cannot be published by accident. To publish, pack them (`npm pack`), put `npm/publish.mjs` in the same folder as the `.tgz` files, sign in with `npm login`, and run `node publish.mjs public`, or `node publish.mjs @my-team` for an organization on npm.

## GitHub

`check.yml` runs every test on each push to `main`. `release.yml` builds the packages on macOS, Windows and Linux, installs one on each and opens it. It then makes a `.dmg`, an `.exe`, a `.deb` and an `.AppImage`, installs one on each system and opens it. When it publishes, those go to a release on GitHub, with what `CHANGELOG.md` says about the version. A version that is missing there cannot be released. Start it by hand under Actions to try that without publishing.

To publish, set the repository variable `NPM_TARGET` to `public` or `@my-team`, and start `release.yml` by hand with **Publish to npm** ticked, or push a tag such as `v1.22.0` that matches the version in `package.json`.

All seven packages are published under the npm user who has them, such as `@my-name/storelight` and `@my-name/storelight-linux-x64`. The small package also goes out as plain `storelight`. If npm refuses that name, the one with the scope still works. When no token is used, put that scope in the repository variable `APP_SCOPE`.

npm accepts a workflow without a token only for packages that exist. The first version therefore needs an npm token as the repository secret `NPM_TOKEN`, with a short life, permission to publish, and two-factor bypass. Afterwards run `npm trust github <package> --repo <owner>/<repository> --file release.yml --allow-publish` for each of the seven packages, and delete the secret and the token.

At the end, `release.yml` publishes the extension to the VS Code Marketplace without a token. The publisher `cmsdev` there has a trusted publishing policy for this repository and `release.yml`, without an environment.

`release.yml` opens the app on Apple silicon, 64-bit Windows and 64-bit Linux. The apps for Intel Macs and for ARM versions of Windows and Linux are built, but have not been run on such a computer.

The app icon is drawn in `build/icon.svg`. Export it to `build/icon.png` at 1024 px after a change.

## Languages

The code is in English. While the app is built, `i18n/mark.ts` puts every text for people through `src/renderer/src/words.ts`, which looks it up in `src/renderer/src/words/<language>.json`. The key is the English text, with `{0}`, `{1}` for what stands in it. A text that is not in the file stays in English, so a language can be added bit by bit: make the file, then add it to `LANGUAGES` in `src/shared/types.ts`, to `words.ts`, and to the menu in `src/main/index.ts`. `tests/unit/words.test.ts` fails when a key is no longer in the code or a `{0}` is missing. Do not translate a word that the code compares with, and never put a value from a database through `t`.
