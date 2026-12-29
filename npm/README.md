<div align="center">

<img src="https://chandra-mauli-sharma.github.io/storelight/icon.svg" width="96" height="96" alt="Storelight icon">

# Storelight, a universal database client

**One desktop app for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite, DuckDB, ClickHouse, BigQuery, Spanner, Snowflake, Redshift, Databricks, SAP HANA, Db2, Trino, InfluxDB, Kafka, MongoDB, CouchDB, Qdrant, Neo4j, Cassandra, DynamoDB, Cosmos DB, Elasticsearch and Redis.**<br>
SQL editor, data browser, charts, AI help and a built-in MCP server. For macOS, Windows and Linux.

[Website](https://chandra-mauli-sharma.github.io/storelight/) · [Install](#install) · [Features](#features) · [AI and MCP](#ai-and-mcp) · [Questions](#questions) · [Compare](https://chandra-mauli-sharma.github.io/storelight/compare/) · [What is new](https://chandra-mauli-sharma.github.io/storelight/news/)

<img src="https://chandra-mauli-sharma.github.io/storelight/img/table.webp" alt="Storelight, a database GUI, showing the orders table of a PostgreSQL database with one row opened as a form">

</div>

## Install

```sh
npx storelight@latest
```

This installs the Storelight desktop app, without an administrator, and opens it. Run the same command again to update. Your connections stay. It needs [Node.js](https://nodejs.org) 20.6 or later. Without it, [download the app](https://chandra-mauli-sharma.github.io/storelight/download/).

No database at hand? [Try it in your browser](https://chandra-mauli-sharma.github.io/storelight/try/). Or choose **Try sample data** when it opens, or **Query a file** to use SQL on a CSV, Excel or JSON file.

## Databases

| Database | What you can do |
|---|---|
| **MySQL and MariaDB** | Query, edit, design tables, routines and triggers, manage users, back up |
| **PostgreSQL** | Query, edit, design tables, routines and triggers, manage users, back up |
| **SQL Server** | Query, edit, design tables, routines and triggers, manage users, back up |
| **Oracle** | Query, edit, design tables, run and edit PL/SQL with packages and triggers, manage users, compare, back up |
| **SQLite** | Query, edit, design tables, views and triggers, back up |
| **Turso, libSQL and Cloudflare D1** | Query, edit, design tables, views and triggers, back up |
| **DuckDB** | Query, edit, design tables, macros, query plans, back up |
| **ClickHouse** | Query, browse, chart, explain, import and export, back up, compare, manage users |
| **BigQuery** | The same, with a limit on what a query may read and cost (new) |
| **Google Spanner** | Query, edit, transactions, design tables, interleaved tables in the diagram (new) |
| **Snowflake** | The same, with an access token or a private key (new) |
| **Amazon Redshift** | Query, transactions, imports, design tables, diagram, plans that show where rows are sent (new) |
| **Databricks** | Browse Unity Catalog without a warehouse, query, imports, design tables, query plans (new) |
| **SAP HANA** | Browse, edit rows, procedures and functions, imports, design tables, query plans, sessions (new) |
| **IBM Db2** | Browse, edit rows, SQL PL procedures and functions, imports, design tables, query plans, sessions (new) |
| **Azure Cosmos DB** | Browse, edit, query over all partitions, imports, change many items with one statement (new) |
| **Amazon Athena** | Browse without cost, query, and see how much each query read (new) |
| **MotherDuck** | Everything that works with a DuckDB file (new) |
| **Trino** | Every catalog, schema, table, view and function, and queries that join several databases (new) |
| **InfluxDB** | Versions 1, 2 and 3: measurements as tables with the newest points first, InfluxQL, Flux and SQL, charts, imports and writing points (new) |
| **MongoDB** | Browse and edit documents, and run commands such as `db.orders.find({ status: "paid" })`, back up and compare |
| **Kafka** | Topics as tables, search inside messages, listen, send, and see how far behind each reader is (new) |
| **Qdrant** | Collections as tables, points you can edit, filters, search by meaning and imports (new) |
| **CouchDB** | Databases as tables, documents you can edit, `_find` with filters, views, indexes and imports (new) |
| **Neo4j** | Nodes and relationships as tables you can edit, Cypher with suggestions, and results drawn as a graph (new) |
| **Cassandra and ScyllaDB** | Browse, filter and edit rows, write CQL, import and export |
| **DynamoDB** | Browse, filter and edit items, write PartiQL or any DynamoDB operation, import and export |
| **Elasticsearch and OpenSearch** | Browse and edit documents, run requests as in Kibana, SQL and ES\|QL, import and export |
| **Redis** | Browse and edit keys, run commands, and watch messages live |
| **CSV, Excel and JSON files** | Open them as tables, join them and query them with SQL |

## Features

Coming from DBeaver, TablePlus, DataGrip, MySQL Workbench or pgAdmin? Bring your connections over in a few clicks.

### SQL editor and charts

Autocomplete suggests your own tables, columns, functions and enum values, and writes whole joins from your foreign keys. Get several results per run, saved queries and history. Turn any result into a line or bar chart or a pivot table, see what changed since an earlier run, and pin numbers, charts and tables from all your databases to a dashboard that refreshes by itself. Or say what you want to see, and let AI write the cards.

<img src="https://chandra-mauli-sharma.github.io/storelight/img/chart.webp" alt="A SQL query in the editor with its result drawn as a line chart by month">

<img src="https://chandra-mauli-sharma.github.io/storelight/img/complete.webp" alt="SQL autocomplete suggesting joins and tables of the open database">

### Query plans you can read

Explain draws the plan as a tree and marks the slowest step, so you can see why a query is slow.

<img src="https://chandra-mauli-sharma.github.io/storelight/img/plan.webp" alt="A query plan as a tree, with the time and rows of each step">

### Schema diagrams

Draw a database with its foreign keys, and copy the diagram as Mermaid.

<img src="https://chandra-mauli-sharma.github.io/storelight/img/diagram.webp" alt="An entity relationship diagram of six tables and the keys that link them">

### And the rest of the job

- Edit rows in tables and in query results, and see the SQL before it runs
- Create and change tables, views, functions, procedures and triggers
- Compare two databases, or the rows of two tables, and get the SQL that makes them alike
- See the places in a result on a map, without sending them to a map service
- Choose your own keyboard shortcuts, or write with the keys of Vim
- Query from a terminal too: `npx storelight query Shop "SELECT …"`, or the rows of a CSV file
- Keep the structure of a database, see later what changed, and save the changes as a migration
- Copy tables between different kinds of database
- Import CSV, Excel and JSON, and export CSV, Excel, JSON, SQL, Markdown, HTML and XML
- Send a result to Google Sheets, by hand or on a schedule
- Find a value in every table at once, or a word in the SQL of views, routines and triggers
- Fill tables with realistic test data
- Connect through an SSH tunnel or TLS
- Mark a connection as production, so that it asks before every write, or as read-only

## AI and MCP

**Ask AI** writes, explains, fixes and speeds up queries beside the editor. Use Claude or OpenAI with your own key, or a model on your own computer, such as one in Ollama or LM Studio. It sees the names of your tables and columns, and rows only if you allow it.

**The MCP server** lets Claude Code, Claude Desktop, Cursor and other tools that speak the Model Context Protocol work with your databases. It is off until you turn it on. You choose the connections, and nothing is changed until you approve the exact statement in the app. For an update you see each old value beside the new one first.

<img src="https://chandra-mauli-sharma.github.io/storelight/img/ask.webp" alt="Ask AI answering a question in plain words with a query, and its result below">

## Questions

**Where is it installed?**

| System | Folder |
|---|---|
| macOS | The Applications folder it is already in, or the one in your home folder |
| Windows 10 and later | `%LOCALAPPDATA%\Programs\Storelight`, with an entry in the Start menu |
| Linux | `~/.local/share/storelight`, with an entry in the application menu |

**Where do my passwords go?** They stay on your computer, encrypted with a key in the keychain of your system. On Linux, saving them needs a keyring such as GNOME Keyring or KWallet. After an update macOS may ask for your Mac password, so that Storelight can read them. Choose *Always Allow*.

**Does it send my data anywhere?** Storelight talks to your databases, and once a day asks npm for the newest version, which you can turn off. Ask AI sends what you ask, and only to the service you chose.

**Is it a library?** No. It is a desktop app that npm installs. There is nothing to import in your code.

**Is it free?** Yes. It is [open source](https://github.com/Chandra-Mauli-Sharma/storelight) under the MIT License.
