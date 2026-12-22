# DB Client

A desktop client for MySQL, MariaDB and PostgreSQL. Built with Electron, React and TypeScript.

## What it does

- **Connections:** direct or through an SSH server (password, key file or agent), with optional TLS and certificate checks. Passwords are encrypted with a key kept in the system keychain. You can paste a `mysql://` or `postgres://` URL.
- **Queries:** an editor with completion from your own schema, several results per run, stop, formatting, manual transactions, history, and tabs that survive a restart.
- **Tables:** browse, sort, filter and page. Edit, add and delete rows, then review the SQL before it is saved. See columns, indexes, foreign keys and the definition.
- **Exports:** CSV, JSON or SQL inserts. Whole tables and query results stream to disk, so size is not limited by memory.

## How it protects your data

- Numbers and dates are shown exactly as the server sent them. `BIGINT` and `DECIMAL` values are never rounded.
- Row changes run in one transaction. If a row was changed by someone else after you loaded it, nothing is saved and you are told.
- Tables without a primary key or a unique, non-null key cannot be edited.
- Each tab has its own server connection, so a transaction or a slow query in one tab does not affect another.
- A connection marked *Production* asks before every write, and asks you to type its name before anything destructive.
- A *Read-only* connection blocks writes in the app and also sets the server session to read-only. This prevents accidents. For a hard guarantee, use a database account without write permission.
- The history stays on this computer, and passwords in `CREATE USER` and similar statements are hidden.

## Shortcuts

| | |
|---|---|
| ⌘↩ / ⇧⌘↩ | Run the statement at the cursor or the selection / run all |
| ⌘. | Stop |
| ⌘T, ⌘W, ⌘S, ⌘O | New query, close, save, open a file |
| ⌘P | Go to table |
| ⌘Y | History |
| ⌘R | Refresh |
| ⇧⌘F | Format SQL |

## Develop

Needs Node 22.12 or later. Docker is needed only for the integration and end-to-end tests.

```sh
npm install
npm run dev                # start the app with live reload
npm run typecheck
npm test                   # unit tests
npm run db:up              # throwaway databases on ports 33061, 33062 and 54321
npm run test:integration
npm run test:e2e           # drives the real app
npm run db:down
```

`src/core` holds the database code and does not depend on Electron. `src/main` is the app process: storage, dialogs and the request handlers. `src/renderer` is the interface. `src/shared` is used by both sides. The interface has no direct access to Node, files or the network. Every request goes through `src/main/handlers.ts`.

## Package for macOS

```sh
npm run package:mac        # writes release/DB Client-<version>-arm64-mac.zip
```

To share the app without a security warning, it must be signed with an Apple Developer ID and notarized. On a Mac, set `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`, then run the same command.

A build made on Linux is unsigned, and Apple Silicon refuses to run unsigned apps. Sign it with `rcodesign sign "DB Client.app"` or build on a Mac.

Settings, connections, history and logs are in `~/Library/Application Support/DB Client`.

## Not included

SSL certificates issued to an IP address cannot be checked for MySQL, so use a host name with the strictest encryption setting. There is no table designer, CSV import, user management, or automatic update.
