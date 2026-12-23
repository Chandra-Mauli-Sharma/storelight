# Rowlight

A desktop client for MySQL, MariaDB, PostgreSQL, Microsoft SQL Server and SQLite, for macOS, Windows and Linux. Built with Electron, React and TypeScript.

## What it does

- **Connections:** direct or through an SSH server (password, key file or agent), with optional TLS and certificate checks. Passwords are encrypted with a key kept in the system keychain. Group them in folders. Paste a `mysql://`, `mariadb://`, `postgres://`, `sqlserver://` or JDBC URL, a `Server=…;Database=…` connection string, or a whole `DATABASE_URL=` line, to fill in the form.
- **SQLite:** open a database file, or create one. Nothing has to be installed.
- **SQL Server:** T-SQL scripts with `GO` and variables, tables, views, routines, triggers, plans and server activity. It signs in with a SQL Server user name and password. Users, roles, rights, comparing and backups work too.
- **Back up and restore:** right-click a database. MySQL and MariaDB are saved as one SQL file with tables, rows, views, triggers, routines and events. SQL Server 2017 or later is saved as one SQL file too, and Rowlight restores it in full or not at all. It leaves out filegroups, compression and other storage settings, and refuses databases with something it cannot save, such as memory-optimized or temporal tables, rather than leave it out. For those, use the server's own `BACKUP DATABASE`. SQLite is saved as a copy that is safe to take while the file is in use. PostgreSQL uses its own `pg_dump` and `psql`, which must be installed and at least as new as the server. Restoring also accepts files from `mysqldump`, and `.gz` files.
- **Queries:** an editor with completion from your own schema, several results per run, stop, formatting, manual transactions, history, saved queries, and tabs that survive a restart. Write `:name` in a query to be asked for its value each time. Explain shows the query plan as a tree, marks the slowest step, and can run the query to measure it.
- **Edit results:** change, add or delete rows directly in the result of a query on one table that includes its key, then review the SQL before it is saved.
- **Views, routines, triggers and MySQL events:** right-click to create, edit, run or drop them. Run asks for each argument. Editing opens a script that replaces the old version.
- **Charts:** draw any result as bars or lines, combine rows by sum or average, split by a column, and copy the chart as an image.
- **Find a value:** right-click a database to look for an email, a number or a name in every column of every table, then open the matching rows. Very large tables are left out unless you ask for them.
- **Copy tables:** copy one table or many, with their rows, to another connection. Between two databases of the same kind the copy is exact. On SQL Server that needs the types and functions a table uses to exist there too. Otherwise the types are translated, and you are told what was left out, such as foreign keys. Each table is copied in full or not at all.
- **Tables:** browse, sort, filter and page. Edit, add and delete rows, then review the SQL before it is saved. Follow foreign keys in both directions, filter from the right-click menu, copy as CSV, JSON, SQL or Markdown, and paste a block from a spreadsheet.
- **Structure:** create and change tables, with their columns, indexes and foreign keys. The SQL is shown before it runs. Rename, empty or drop from the sidebar.
- **Diagram:** right-click a database or schema to see its tables and how they are linked. Drag to arrange, or copy it as Mermaid.
- **Users and rights:** right-click a connection to create users and roles, change passwords, lock or remove accounts, and choose what each may do on a server, database, schema or table. The SQL is shown before it runs. Rights on single columns, routines and single PostgreSQL tables are left to SQL.
- **Compare:** right-click a database and choose *Compare with…* to see how its tables, views, routines and triggers differ from another one, such as staging and production. Rowlight writes the SQL that makes them alike, and nothing changes until you run it. Partitions, events, rights, and the user that something belongs to are not compared. On PostgreSQL, a view that is in the way of a change is dropped and made again, and if any part fails, none of it happens. On SQL Server, neither are XML, spatial and full-text indexes, storage settings, and the default collation of the database, and changes to temporal, partitioned and memory-optimized tables are left for you.
- **Compare rows:** right-click a table and choose *Compare rows with…* to see which rows are missing, different or extra in another table of the same kind of database. Rows are matched by primary key, and you choose which columns count. Rowlight writes the SQL in one transaction, and rows are only deleted when you ask for it. It handles up to 5 million rows, and lists up to 20,000 that differ.
- **Test data:** right-click a table and choose *Fill with test data…*. Rowlight suggests something for each column from its name, type and links, such as names, prices, dates, or rows of another table, and shows examples before you add up to a million rows. Unique values stay unique, and either all rows are added or none. It does not read check constraints, so set the limits yourself where a table has them.
- **Server activity:** right-click a connection to see what the server is running, who waits for whom, and to stop a query or close a connection.
- **Imports:** CSV, Excel (.xlsx) and JSON files into a table, or into a new table whose column types are chosen from the values. Every row is added, or none.
- **AI access:** a built-in MCP server, so Claude, Cursor and other AI tools can use the connections you choose.
- **Exports:** CSV, JSON or SQL inserts. Whole tables and query results stream to disk, so size is not limited by memory.

## How it protects your data

- Numbers and dates are shown exactly as the server sent them. `BIGINT` and `DECIMAL` values are never rounded.
- Row changes run in one transaction. If a row was changed by someone else after you loaded it, nothing is saved and you are told.
- Tables without a primary key or a unique, non-null key cannot be edited.
- Each tab has its own server connection, so a transaction or a slow query in one tab does not affect another.
- A connection marked *Production* asks before every write, and asks you to type its name before anything destructive.
- A *Read-only* connection blocks writes in the app and also sets the server session to read-only, which SQL Server does not offer. This prevents accidents. For a hard guarantee, use a database account without write permission.
- The history stays on this computer, and passwords in `CREATE USER` and similar statements are hidden.

## AI access (MCP)

AI access is off until you turn it on with the spark button at the top of the sidebar. There you choose what each connection allows, and copy the setup for your tool. For Claude Code it is:

```sh
claude mcp add --transport stdio --scope user rowlight -- "/Applications/Rowlight.app/Contents/MacOS/Rowlight" --mcp
```

Rowlight must be open while the tool uses it.

| Tool | What it does |
|---|---|
| `list_connections`, `list_schemas`, `list_tables`, `describe_table` | Look around |
| `run_query` | Runs one read, with a 30 second limit |
| `execute_statement` | Runs one change, after you approve the exact SQL in the app |
| `open_query_in_app` | Puts SQL in a tab for you to check and run |

- A connection is hidden from AI tools until you share it, and passwords are never sent to them.
- Reads run in a transaction that is always rolled back, and that is read-only except on SQL Server, which has no such thing. Functions known to reach files or other sessions are refused. That list cannot be complete, so share a database account with few rights when the data matters.
- Rows that a tool reads go to the AI service behind it.
- Everything a tool runs, or was refused, appears in History under its name.
- The app listens on a socket file that only your user account can open. It opens no network port. Any program running as you can use it while AI access is on.

## Shortcuts

| | |
|---|---|
| ⌘↩ / ⇧⌘↩ | Run the statement at the cursor or the selection / run all |
| ⌘. | Stop |
| ⌘T, ⌘W, ⌘S, ⌘O | New query, close, save, open a file |
| ⌘K | Search tables, connections and actions |
| ⌘Y | History |
| ⌘R | Refresh |
| ⇧⌘F | Format SQL |
| ⌘E | Explain the statement at the cursor |
| ⌘D / ⇧⌘D | Save the query / open saved queries |

## Develop

Needs Node 22.12 or later. Docker is needed only for the integration and end-to-end tests.

```sh
npm install
npm run dev                # start the app with live reload
npm run typecheck
npm test                   # unit tests
npm run db:up              # throwaway databases on ports 33061, 33062, 54321 and 14331
npm run test:integration
npm run test:e2e           # drives the real app
npm run db:down
```

`src/core` holds the database code and does not depend on Electron. SQLite runs in a process of its own (`src/core/sqliteHost.ts`), because that is the only way to stop a long query. `src/main` is the app process: storage, dialogs and the request handlers. `src/renderer` is the interface. `src/shared` is used by both sides. `src/mcp` holds the tools that AI clients see, and `src/main/ai.ts` decides what they may do. The interface has no direct access to Node, files or the network. Every request goes through `src/main/handlers.ts`.

## Package for macOS

```sh
npm run package:mac        # writes release/Rowlight-<version>-arm64-mac.zip
```

To share the app without a security warning, it must be signed with an Apple Developer ID and notarized. On a Mac, set `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`, then run the same command.

A build made on Linux is unsigned, and Apple Silicon refuses to run unsigned apps. Sign it with `rcodesign sign "Rowlight.app"` or build on a Mac.

## Package for every system

```sh
npm run package            # builds the apps for macOS, Windows and Linux into release/
node npm/build.mjs         # writes the npm packages to release/npm
```

Sign the two Mac apps before the second step. `npx rowlight@latest` then installs, updates and opens the app. A small package picks one of six others, so only the app for that computer is downloaded. macOS and Windows warn about files from a browser, and npm does not mark its files as such. The packages are marked private, so they cannot be published by accident. To publish, pack them (`npm pack`), put `npm/publish.mjs` in the same folder as the `.tgz` files, sign in with `npm login`, and run `node publish.mjs public`, or `node publish.mjs @my-team` for an organization on npm.

## GitHub

`check.yml` runs every test on each push to `main`. `release.yml` builds the packages on macOS, Windows and Linux, installs one on each and opens it. Start it by hand under Actions to try that without publishing.

To publish, set the repository variable `NPM_TARGET` to `public` or `@my-team`, and start `release.yml` by hand with **Publish to npm** ticked, or push a tag such as `v1.22.0` that matches the version in `package.json`.

npm accepts a workflow without a token only for packages that exist. The first version therefore needs an npm token as the repository secret `NPM_TOKEN`, with a short life, permission to publish, and two-factor bypass. Afterwards run `npm trust github <package> --repo <owner>/rowlight --file release.yml --allow-publish` for each of the seven packages, and delete the secret and the token.

The Windows app has not been run on Windows, and the Intel Mac and ARM apps have not been run on such a computer.

Settings, connections, history and logs are in `~/Library/Application Support/DB Client`, on Windows in `%APPDATA%\DB Client`, and on Linux in `~/.config/DB Client`.

## Not included

SQL Server is reached with a user name and password of its own. Windows and Microsoft Entra sign-in, and instances that are only known by name, are not supported, so give the port. SSL certificates issued to an IP address cannot be checked for MySQL, so use a host name with the strictest encryption setting. The table designer cannot change the primary key of an existing table, and MySQL cannot undo a structure change that fails part of the way. SQLite cannot change the type or default of a column that exists, so the designer does not offer it. Encrypted SQLite files cannot be opened. A backup leaves out user accounts, their rights and server settings, and restoring one never replaces tables that exist. There is no automatic update.

## Credits

Interface icons are from [Phosphor](https://phosphoricons.com) (MIT). Database logos are from [Simple Icons](https://simpleicons.org) and belong to their owners. Microsoft does not allow its own to be used, so SQL Server has a plain picture. The app icon is drawn in `build/icon.svg`; export it to `build/icon.png` at 1024 px after a change.
