<div align="center">

<img src="build/icon.svg" width="128" alt="">

# Storelight

**A fast, careful desktop client for your databases.**

MySQL · MariaDB · PostgreSQL · SQL Server · Oracle · SQLite · Turso · Cloudflare D1 · DuckDB · MotherDuck · ClickHouse · BigQuery · Google Spanner · Snowflake · Amazon Redshift · Databricks · SAP HANA · IBM Db2 · Trino · Amazon Athena · InfluxDB · MongoDB · Kafka · Firestore · CouchDB · Qdrant · Neo4j · Cassandra · ScyllaDB · DynamoDB · Azure Cosmos DB · Elasticsearch · OpenSearch · Redis<br>
macOS · Windows · Linux

[![Newest version](https://img.shields.io/npm/v/storelight?label=version&color=0d6f66)](CHANGELOG.md) [![Tests](https://github.com/Chandra-Mauli-Sharma/storelight/actions/workflows/check.yml/badge.svg)](https://github.com/Chandra-Mauli-Sharma/storelight/actions/workflows/check.yml) [![MIT License](https://img.shields.io/badge/license-MIT-0d6f66)](LICENSE) [![Storelight MCP on mcprush](https://mcprush.com/badge/chandra-mauli-sharma-storelight-mcp/score.svg)](https://mcprush.com/to/chandra-mauli-sharma-storelight-mcp?ref=badge) [![Verified by M8ven](https://m8ven.ai/badge/mcp/chandra-mauli-sharma/storelight?variant=verified)](https://m8ven.ai/mcp/chandra-mauli-sharma/storelight?s=readme)

[Try it in your browser](https://chandra-mauli-sharma.github.io/storelight/try/) · [Install](#install) · [Features](#features) · [AI](#ai) · [For teams](#for-teams) · [In pull requests](#in-pull-requests) · [Guide](docs/GUIDE.md) · [What is new](CHANGELOG.md) · [Contribute](CONTRIBUTING.md)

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

npm may ask *Ok to proceed?* first: press Enter. It then downloads 90 to 160 MB, installs Storelight without an administrator and opens it. From then on, open it like any other app. Run the command again to update. Your connections stay.

Without Node.js, [download it](https://chandra-mauli-sharma.github.io/storelight/download/) for macOS, Windows or Linux. Those files are not signed by Apple or Microsoft yet, so your computer stops them the first time:

- **macOS:** open Storelight, and choose *Done* in the warning. Then go to *System Settings → Privacy & Security*, scroll down, and choose *Open Anyway*.
- **Windows:** choose *More info*, then *Run anyway*.

With the command above, there is no such warning.

To look around first, [try it in your browser](https://chandra-mauli-sharma.github.io/storelight/try/) with a sample shop, or choose *Try sample data* when it opens.

## Features

<table>
<tr>
<td width="50%" valign="top">

**From a query to a dashboard**

Run several statements at once, and turn a result into a chart, a pivot table or a map. Pin numbers and charts from all your databases to a dashboard that refreshes by itself, or keep text and queries together in a notebook.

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

- Join tables of different databases in one query, such as MySQL with MongoDB
- Edit rows in tables and query results
- Create and change tables, views, routines and triggers
- Compare two databases, and get the SQL that makes them alike
- See what changed in a database, and save it as a migration
- Look into Kafka topics, search inside messages, and see who is behind
- Set up PostgreSQL publications and subscriptions, and find slots that fill the disk
- See dashboards, run saved queries and answer AI tools from your phone, on the same Wi-Fi
- Use the everyday screens in Chinese, French, German, Hindi, Portuguese or Spanish
- Add your own ways to copy, show and change things with plugins in JavaScript, which cannot reach the network or your databases
- Run migration files in order, with a history of what ran, when and by whom
- Find missing, duplicate and unused indexes
- See which queries cost a server the most time, and what would help
- Find the databases that run on your computer or in Docker, and open one with a click
- Back up, restore, and copy tables between kinds of database
- Copy a small piece of production into a test database, with everything that belongs to it and personal data replaced
- Import CSV, Excel and JSON, or query the files with SQL. Export those, Parquet and more
- Take all you keep in Storelight to another computer in one locked file
- Send a result to Google Sheets, by hand or on a schedule
- Bring the different spellings of a value together, with help from AI
- Keep the history of a table: who changed a row, when, and what was there before, and put it back
- Search by meaning in PostgreSQL with pgvector, in DuckDB and in Qdrant
- Teach AI your own words, such as what an “active customer” is
- Watch how a server does over days and weeks, and hear when it stops answering
- See why a number went up or down, split by what changed it most
- Draw new tables and foreign keys in the diagram, and create them all at once
- Copy tables as TypeScript types, Prisma or Drizzle models, or DBML
- Translate a query from one kind of database to another
- Test which of two queries is faster, on one database or on two
- Find and replace text in a table, and see every change before it is saved
- Run queries on a schedule, with alerts on your computer, in Slack or Teams, or by email
- Give each AI tool its own rules: what it sees, how many rows it may change, and at what hours
- Replay what an AI tool did step by step, and go back to before any step
- Find personal data, see who can read it, and save or remove everything about one person
- Ask “Why is it slow right now?” and get the likely cause, with what to do about it
- Rehearse a change, by you or by an AI tool: see every row before and after, then save exactly that or nothing
- Go through a PostgreSQL function line by line, and see every value as it changes
- Review a query before it runs: likely mistakes are marked as you write, and missing indexes are found
- Follow a column back to the tables it comes from, and see what uses a table before you change it
- Check the data of a table, now or on a schedule: empty values, duplicates, links that lead nowhere, and your own rules
- Fill tables with realistic test data
- Manage users and rights, and stop what the server is running
- Share queries and dashboards through a folder or Git
- Connect through SSH, TLS, a proxy or AWS IAM, or let a command start a VPN or fetch the password first
- Query from a terminal too: `npx storelight query Shop "SELECT …"`, or the rows of a CSV file
- Write with the keys of Vim, if you like

</td>
</tr>
</table>

The [guide](docs/GUIDE.md) describes each one, with its limits.

## For teams

<img src="docs/images/team-request.png" alt="A change that waits for a second person, with its reason and the row before and after">

Run Storelight on a server, and your team opens it in a browser. Nobody needs a database password. You say who may read, who may change, and whose changes need a yes from someone else, who sees every row before and after. Everything is written down, and changes can be taken back. Administrators see what each person can reach, with every AI key and sign-in, and can end any of it at once. People who don't write SQL fill in forms that you make from a query.

```sh
docker run -d --name storelight -p 127.0.0.1:8420:8420 -v storelight:/data ghcr.io/chandra-mauli-sharma/storelight
docker logs storelight   # shows the link for the first administrator
```

The [guide for teams](docs/TEAMS.md) covers people, https and backups.

## In pull requests

`npx storelight check db/migrations` reads migration files and says which statements lose data, stop an app that is running or hold a table up. It needs no database. As a GitHub Action it marks the lines of a pull request and writes one comment:

```yaml
- uses: actions/checkout@v4
- uses: Chandra-Mauli-Sharma/storelight@v1.86.0
```

The [guide to the check](docs/CHECK.md) lists what it finds and how to allow a change that is meant.

## In VS Code

The Storelight extension underlines the same statements while you write a migration, with the reason and what is usually done in its place, and a quick fix for a change that is meant. It also offers the app to the AI tools of VS Code through MCP. Install it from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=cmsdev.storelight), or search for Storelight under Extensions. Each release also has it as a `.vsix` file for *Extensions: Install from VSIX…*. The [page of the extension](vscode/README.md) says more.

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

Built with Electron, React and TypeScript. See [how to test, package and publish it](docs/DEVELOPMENT.md), and [how to help](CONTRIBUTING.md).

## Credits

Interface icons are from [Phosphor](https://phosphoricons.com) (MIT). Database logos are from [Simple Icons](https://simpleicons.org) and belong to their owners. Microsoft does not allow its own to be used, so SQL Server has a plain picture, and so has Oracle.

## License

Storelight is open source under the [MIT License](LICENSE).
