# Storelight for VS Code

Storelight reads the SQL files you write and underlines the statements that are dangerous to run on a live database. It is the same check as [`npx storelight check`](https://github.com/Chandra-Mauli-Sharma/storelight/blob/main/docs/CHECK.md) and the Storelight GitHub Action, so you see in the editor what a pull request would be stopped for.

![A migration file in VS Code with two statements underlined, and the reasons in the list of problems](https://raw.githubusercontent.com/Chandra-Mauli-Sharma/storelight/main/docs/images/vscode.png)

## What it finds

- **Data that is lost:** `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, and an `UPDATE` or `DELETE` without `WHERE`.
- **An app that stops:** a new column that must have a value but has no default, a rename, an index that is built while the table is locked, a key or a unique rule that is checked against every row at once.
- **A rewrite of the whole table:** a column that gets another type.

Each finding says why it matters and what is usually done in its place. It works for PostgreSQL, MySQL and MariaDB, SQL Server, Oracle and SQLite. Storelight tells the kind of database from how the file is written, or you set it.

Nothing leaves your computer: the files are read inside the editor, and no database is needed.

## When a statement is meant

Choose the quick fix **Storelight: allow this here**, or write the comment yourself on the line above the statement:

```sql
-- storelight: allow drop-column
ALTER TABLE orders DROP COLUMN legacy_code;
```

`-- storelight: allow all` allows everything in the statement below it.

## Settings

| Setting | What it does |
| --- | --- |
| `storelight.check.enabled` | Turns the check on or off. |
| `storelight.check.files` | Which SQL files are checked, as a glob. For only your migrations: `**/migrations/**/*.sql`. |
| `storelight.check.engine` | The kind of database: `auto`, `postgres`, `mysql`, `mssql`, `oracle` or `sqlite`. |
| `storelight.mcp.enabled` | Offers the Storelight app to AI tools in the editor as an MCP server. |

## Commands

- **Storelight: Check this SQL file** counts what was found and opens the list.
- **Storelight: Open the database client** starts the Storelight app from a terminal with `npx storelight@latest`.

## The database client and AI tools

[Storelight](https://chandra-mauli-sharma.github.io/storelight/) is a free database client for more than twenty kinds of database. With this extension, the AI tools of VS Code 1.101 or later can use the connections you share in it through MCP: the app must be open, and MCP is off in the app until you turn it on and choose what each connection allows.

MIT licence. Questions and problems: [GitHub](https://github.com/Chandra-Mauli-Sharma/storelight/issues).
