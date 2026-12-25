<div align="center">

<img src="build/icon.svg" width="128" alt="">

# Storelight

**A fast, careful desktop client for your databases.**

MySQL · MariaDB · PostgreSQL · SQL Server · Oracle · SQLite · DuckDB · ClickHouse · MongoDB · Cassandra · ScyllaDB · DynamoDB · Elasticsearch · OpenSearch · Redis<br>
macOS · Windows · Linux

[Install](#install) · [Features](#features) · [AI](#ai) · [Guide](docs/GUIDE.md) · [Development](docs/DEVELOPMENT.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/table-dark.png">
  <img src="docs/images/table.png" alt="Storelight showing the orders table of a PostgreSQL database">
</picture>

</div>

## Install

With [Node.js](https://nodejs.org) 20.6 or later:

```sh
npx storelight@latest
```

This installs Storelight without an administrator and opens it. Run it again to update. Your connections stay. To look around first, choose *Try sample data* when it opens.

## Features

<table>
<tr>
<td width="50%" valign="top">

**Query and chart**

SQL on CSV, Excel and JSON files, several results per run, snippets, saved queries and history. A check-up lists missing, duplicate and unused indexes with the SQL that fixes them, and AI suggests faster ways to run a slow query that are timed before you trust them. Turn any result into a chart or a pivot table, compare it with an earlier run, and pin numbers, charts and tables from all your databases to a dashboard that refreshes by itself. Or say what you want to see, and let AI write the cards. Notebooks keep text, queries and results on one page that you can run again. Share queries, notebooks and dashboards with others as plain files in a folder or Git repository.

<img src="docs/images/chart.png" alt="A query with its result drawn as a line chart">

</td>
<td width="50%" valign="top">

**Write SQL faster**

The editor suggests your own tables, columns, functions and enum values, going by where the cursor is, and writes whole joins from your foreign keys. Or build a query by clicking, and watch the SQL being written.

<img src="docs/images/complete.png" alt="The editor suggesting joins and tables of the open database">

</td>
</tr>
<tr>
<td width="50%" valign="top">

**See why a query is slow**

Explain draws the plan as a tree and marks the slowest step. It can also run the query and measure it.

<img src="docs/images/plan.png" alt="The plan of a query with the time of each step">

</td>
<td width="50%" valign="top">

**Understand a database**

Draw its tables and how they are linked, follow foreign keys in both directions, and find a value in every table at once.

<img src="docs/images/diagram.png" alt="A diagram of six linked tables">

</td>
</tr>
<tr>
<td colspan="2" valign="top">

**Do the whole job**

- Edit rows in tables and query results
- Create and change tables, views, routines and triggers
- Compare two databases, or the rows of two tables, and get the SQL that makes them alike
- See the places in a result on a map, without sending them to a map service
- Keep the structure of a database, see later what changed, and save the changes as a migration
- Back up and restore
- Copy tables between different kinds of database
- Import CSV, Excel and JSON
- Fill tables with realistic test data
- Manage users and rights
- See and stop what the server is running
- Connect through SSH and TLS

</td>
</tr>
</table>

The [guide](docs/GUIDE.md) describes each one, with its limits.

## Careful with your data

- **You see the SQL first.** Row and structure edits show their SQL before anything runs.
- **Values stay exact.** `BIGINT`, `DECIMAL` and dates are shown as the server sent them, never rounded.
- **Undo, also for SQL you ran.** Rows that you edited, or that an `UPDATE` or `DELETE` changed, can be put back as they were.
- **Schedules.** A query can run every morning, save its rows to a file, and tell you when a number is too high.
- **No silent overwrites.** If someone else changed a row after you loaded it, nothing is saved and you are told.
- **Production is marked.** Those connections ask before every write, and ask for their name before anything destructive.
- **Passwords are encrypted** with a key in your system keychain.

## AI

**Ask for a query in plain words.** Beside the editor you can have a query written, explained, fixed or made faster by Claude, OpenAI, a model on your own computer with Ollama, or another service. You use your own account there. The service gets the names and types of your tables and columns and the query you ask about, and rows only if you add them to a question, or let it run read-only queries to find the answer itself. That is off until you allow it for a connection.

<img src="docs/images/ask.png" alt="A question in plain words, with the query that answers it">

**Let your AI tools in.** Storelight has a built-in [MCP](https://modelcontextprotocol.io) server, so Claude, Cursor and other AI tools can use the connections you choose. It is off until you turn it on. Its page adds Storelight to Claude Desktop, Cursor or VS Code with one click. Then ask Claude what is in your database, have it build a dashboard that opens in the app, or let it find what to fix. AI tools never get your passwords, and they can only change data after you approve the exact SQL in the app.

<img src="docs/images/mcp.png" alt="The MCP page, where you share a connection and add Storelight to an AI tool">

The guide shows how to set up [Ask AI](docs/GUIDE.md#ask-ai) and [MCP](docs/GUIDE.md#mcp-for-ai-tools).

## Development

```sh
npm install
npm run dev
```

Built with Electron, React and TypeScript. See [how to test, package and publish it](docs/DEVELOPMENT.md).

## Credits

Interface icons are from [Phosphor](https://phosphoricons.com) (MIT). Database logos are from [Simple Icons](https://simpleicons.org) and belong to their owners. Microsoft does not allow its own to be used, so SQL Server has a plain picture, and so has Oracle.

## License

Storelight is open source under the [MIT License](LICENSE).
