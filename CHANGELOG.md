# What is new in Storelight

Newest first. Small fixes are left out.

## 1.86 (30 December 2026)

- The connection form stays open until the database lets you in, and says there what is wrong. When a saved connection fails, *Edit connection* in the message opens it
- Paste `localhost:5432` or `http://localhost` as a host, and Storelight sorts out the port
- A new MySQL query starts in your database when the server has only one
- Without a system keychain, you can go on without saving the password
- Clearer messages when a password is missing, and when MySQL is looked for at the port of another server
- The start page says what you are connected to and leads to a query, and the installer says where to find the app afterwards
- SQL Server: the time limit of a connection also stops a script or a query that has begun to answer

## 1.85 (30 December 2026)

- The team server has an Admin section. Choose a person to see everything they can reach, and change or end it there, or take everything away at once
- Administrators see the AI keys and sign-ins of the whole team, and can end any of them at once
- A record of changes to the team: who invited whom, who changed what someone may do, and what it was before
- One person can be kept out of a connection that everyone else may use. Do not go back to an older version of the server after that, because it would let this person read
- Users and rights: the form for a new user stays open when the list of users arrives late
- SQL Server: the list of what the server runs no longer fails when a program has only just connected
- Kafka: a topic that was only just made, or a partition that moves to another server, no longer gives an error. Storelight asks again for a few seconds, and sends no message twice

## 1.84.1 (30 December 2026)

- Cmd+C and Ctrl+C on the rows of a query copy the cells again when text is selected in the query above

## 1.84 (30 December 2026)

- Connect to Kafka: look at the messages of a topic, newest first, search inside their JSON, listen to new ones, send one, import and export, and see which consumer groups read a topic and how far behind they are
- MongoDB: back up a database into one file and restore it, compare two databases or the documents of two collections, fill a collection with test data, and draw which collections point at each other
- ClickHouse: back up and restore, compare structures and rows, manage users and roles, fill tables with test data, and draw the tables
- PostgreSQL publications and subscriptions: see what a database sends and takes, make, change, pause and remove them, and find replication slots that nobody uses before they fill the disk
- The team server lets people sign in with Google, Microsoft, Okta or any other service that speaks OpenID Connect. Passwords go on working beside it, or can be turned off

## 1.83 (30 December 2026)

- Columns your way: drag a column to another place, or choose which ones to show, their order and which stay at the left from one list. Each table remembers it
- Move to another computer: one file takes your connections, saved queries, notebooks, dashboards, schedules and settings along, locked with a password that you choose. On the other computer you see what is in it and pick what to add, and nothing that is there is replaced
- Export a table or a result as Parquet, also on a schedule and in the terminal. Numbers, dates, JSON and bytes keep their types
- Tables as code: TypeScript types, a model for Prisma or Drizzle, or DBML, for one table or a whole schema, with keys, relations, defaults and enums

## 1.82 (29 December 2026)

- The main pages stand at the left with their names: Saved queries, Notebooks, Dashboards, Schedules, History, MCP and Settings. They stay in sight when the sidebar is hidden
- Long menus have headings, and a field at the top: type a few letters to find an action
- New connection: search among the kinds of database, also by the name of a service such as Supabase, Neon or Turso. A connection that you edit shows its own kind only
- Settings are grouped, with each switch at the right
- Empty lists say what belongs there and have the button for the first one
- The buttons above a query stand in groups, the filter of a table takes less room, and all of it fits smaller windows better

## 1.81 (29 December 2026)

- A pivot table no longer covers the buttons below it in a small window
- The version to try in a browser fills tables with test data again

## 1.80 (29 December 2026)

- Go through a function, procedure or trigger function of PostgreSQL line by line: see and change the values at each line, step into the functions it calls, and stop where you like. What it did is taken back at the end, unless you keep it. This needs the extension `pldbgapi` on the server
- Connect to Google Spanner: browse and edit rows, transactions, imports, the table designer, the diagram with interleaved tables, and query plans
- Connect to Amazon Redshift, as a database of its own instead of as PostgreSQL: its materialized views, tables in S3 and shared tables are listed, and plans show where rows are sent between the nodes
- Connect to Databricks: browse the tables of Unity Catalog without starting a warehouse, run queries and scripts, import files, design tables, and see or stop what runs
- Connect to Azure Cosmos DB for NoSQL, with a key or with Microsoft Entra: browse, filter and edit items, run its queries over all partitions, import files, and change or delete many items with one statement
- Connect to SAP HANA 2 without its client: browse and edit rows, transactions, SQLScript procedures, functions and triggers, imports, the table designer, the diagram, query plans, and see or stop what runs
- Connect to IBM Db2 for Linux, Unix and Windows without its client: browse and edit rows, transactions, SQL PL procedures, functions and triggers, imports, the table designer, the diagram, query plans, and see or stop what runs
- Send a table or a result to Google Sheets, into a new tab or in place of what a tab holds, by hand or on a schedule. This needs the key file of a service account of Google Cloud
- The everyday screens in five more languages: Spanish, Portuguese, French, German and Chinese, next to English and Hindi. Choose one in Settings

## 1.79 (29 December 2026)

- Change the primary key of a table that exists, in *Change structure*: add or remove a column, or give a key to a table that has none. For MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite, BigQuery and Snowflake, and in DuckDB for a table without a key
- SQLite: change the type, the default and NOT NULL of a column that exists, and add or remove foreign keys. The table is made again with all its rows, indexes and triggers, or nothing is changed
- Ask AI about a picture: paste a screenshot of an error or a chart next to your question, drop it, or choose a file. Up to four go along, and they are made smaller first
- Open encrypted SQLite files, made with SQLCipher 1 to 4 and some other programs. Enter the password in the connection. A backup of such a file has the same password
- When a change to an Oracle table fails part of the way, the message says how many steps were already done

## 1.78 (29 December 2026)

- Connect to Amazon Athena with an access key or an AWS profile. It is under Trino. Listing tables and columns costs nothing, and each result says how much Athena read. *Stop* stops the query in AWS too
- Connect to MotherDuck with an access token. It is under DuckDB, and works as a DuckDB file does

## 1.77 (28 December 2026)

- Connect to Turso, any other libSQL server, and Cloudflare D1. They are under SQLite, and browsing, editing, the table designer, the diagram, import, copying and backup work as with a file
- Checks in the table designer: a condition that every row has to keep, such as `price >= 0`. *Try it* counts the rows that break it before you save. For PostgreSQL, MySQL, MariaDB, SQL Server, Oracle, SQLite, and new DuckDB tables
- A row that breaks a check says which condition it was
- Move a tab to its own window: drag it out, right-click it, or choose *Move Tab to a New Window* in the View menu. Closing that window puts the tab back

## 1.76 (28 December 2026)

For everyday work with queries and wide tables:

- Rename a short name, a name from `WITH` or a column from `AS` everywhere in a query: put the cursor on it and press F2
- Fold parts of a long query, such as the queries in `WITH`
- When a statement in a script fails, *Run the other…* runs the rest, past every other error, and each result and error gets its own tab
- Go to a column of a wide table by a part of its name, with ⌘L or Ctrl+L
- JSON as a tree in the value panel, with a button that copies the path of a part
- Choose one of six colors for the app in Settings

## 1.75 (28 December 2026)

Only fixes and polish. Most were found by using the app like someone who opens it for the first time.

- Storelight no longer uses up the connections that a MySQL or MariaDB server allows a user (`max_user_connections`). A connection that was idle for two minutes is closed, and sooner when the server allows no more, also between tabs, MCP and the watch over a server. One with an open transaction, a variable or a temporary table stays open
- Scroll bars always show. A Mac hides them, and a long list looked as if it ended early
- A connection that fails says what to look at: which kind of server usually uses that port, or that the user or password was not accepted
- A password that you typed but chose not to save is not asked for a second time
- When a query names a column that is not there and none has a name like it, the message lists the columns there are
- The form of a new connection shows its fields without scrolling, and the result of *Test* does not cover them anymore
- The buttons without words say what they do at once, and in a small window none of the buttons above a table is cut off
- SQLite tables show how many rows they have, up to 10,000
- *Try sample data* shows its first result right away

## 1.74 (28 December 2026)

- Qdrant: see collections as tables with the payload and vectors of each point, filter, edit, import and export, write its requests, search by meaning, and use it with Ask AI and MCP
- `npx storelight --version` says which version it is
- The form of a connection has no large gap in it anymore
- The MCP page shows all your connections. From the sixth on, they were hidden until you scrolled inside the list

## 1.73 (28 December 2026)

- Search by meaning: when a table has a column of vectors, press *By meaning* and write what you look for, or right-click a row for *Rows that mean the same…*. For PostgreSQL with pgvector and DuckDB, with a model of Ollama, OpenAI or another service like it
- History of a table: right-click it, choose *History of changes…* and press *Keep every change*. From then on you see who added, changed or deleted a row, when, and what was there before, also when another program did it, and you can put it back. For PostgreSQL, MySQL, MariaDB, SQL Server and SQLite
- Your own words for AI: in Ask AI, choose *Teach it your own words…* and say once what “active customer” or “GMV” means in this database. Every answer follows it, and so do AI tools that use the connection through MCP
- How a server did over days and weeks: open *Server activity*, choose *Over time* and press *Start watching*. Once a minute Storelight notes how fast it answers, its queries, connections, waits for locks, reads from memory and size, points out what stands out, and tells you when the server stops answering. For MySQL, MariaDB, PostgreSQL, SQL Server and Oracle
- Clean up a column: Mumbai, "mumbai " and Bombay become one. Right-click a value and choose *Clean up*. Storelight finds what differs in capitals and spaces by itself, and AI finds typing mistakes, short forms and old names. You choose what changes, and a rehearsal shows every row before and after first
- AI explains why a number changed: press *Why?* under a result such as sales by month, or choose *Explain a change* on a dashboard card, and pick two points. AI writes queries that split the number by region, product and more. Storelight runs them, checks that the parts add up, and names the part that made the change. The rows stay on your computer
- Draw a database: in the diagram, press *Draw a table*, pull a line from a column to another table for a foreign key, and create it all in the database at once, in an order that works. What you drew stays until then, and you see the SQL first. For MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, Snowflake, SQLite and DuckDB
- A speed test of two queries: choose *Speed Test of Two Queries…* in the Query menu. Both run in turns, on one database or on two, and you see which is faster, by how much, whether that may be chance, and whether both give the same rows
- Translate a query to another kind of database: MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite and DuckDB, each to each. Choose another connection for a query, or search for *Translate the query*. It works without AI, and says what to look at, such as a comparison that tells capitals from small letters on one side only
- Find and replace in a table: press *Replace*, type both texts, and see what changes. Do it on the page, where you save the new values like any edit, or in the whole table, where a rehearsal shows every row before and after first
- Alerts in Slack, Microsoft Teams and email: a schedule or an alert of a dashboard tells a channel or a mailbox too, and an email can bring the saved Excel or CSV file along

## 1.72 (28 December 2026)

- One question across several databases: in Ask AI, choose *Ask several databases at once…*, tick a PostgreSQL shop, a MongoDB collection and an Excel file, and ask in plain words. Rows that have to be joined are joined on your computer, and only the result goes to the AI service
- Migration files with a history: right-click a database, *Migrations…*, and choose a folder of SQL files. Storelight runs the new ones in order, remembers in the database which ran and by whom, points out what loses data before you run it, takes a change back, and takes over from Flyway, Prisma, dbmate, goose and golang-migrate
- Hindi: choose the language in the settings. The everyday screens are translated, and the rest stays in English for now
- Your phone: scan a code and see your dashboards, run saved queries that only read, check how a server is doing, and allow or refuse what an AI tool wants to change. It works on the same Wi-Fi while Storelight is open, is off until you turn it on, and goes through nobody else's server
- Plugins: small pieces of JavaScript that add ways to copy rows, look at them, or change a query. They run apart from everything else, without the network, your files or your databases
- Firestore: see collections as tables, also those below documents, filter and edit documents, write queries as in the library for Node.js, count and add up, import and export files, and use it with Ask AI and MCP

## 1.71 (28 December 2026)

- An API from a saved query, on the server for teams: a form that reads answers a web address with its rows as JSON or CSV. A program uses the key of a person, sees no more than that person, and each call is in the record
- Fix a failing query of an app: paste the line from the log of Rails, Django, SQLAlchemy, Hibernate, Prisma, Sequelize or PostgreSQL, and the editor makes it a query that runs, with its values filled in
- Branches of a database: right-click a MySQL, MariaDB, PostgreSQL or SQL Server database and choose *Make a branch…* for a full copy beside it on the same server. Try anything there, compare it with where it came from, take over what you want as SQL, and delete it again
- What it cost, for BigQuery and Snowflake: the last 30 days by day, person, warehouse and query, in money at a price you can change

## 1.70 (28 December 2026)

- An extension for VS Code: it underlines the statements in a SQL file that lose data, stop an app or rewrite a table, says what is usually done in their place, and has a quick fix for a change that is meant. It also offers Storelight to the AI tools of VS Code through MCP. Each release has it as a `.vsix` file

## 1.69 (28 December 2026)

- A safety check for database changes: `npx storelight check db/migrations` reads migration files and says which statements lose data, stop an app that is running or hold a table up, such as a dropped column, a required column without a default or an index that makes writes wait. A [GitHub Action](docs/CHECK.md) does it in every pull request, marks the lines and writes one comment. It needs no database and not the app
- Move a whole database to another kind: right-click a database, *Move to another database*. Tables, rows, foreign keys and views go from any of MySQL, MariaDB, PostgreSQL, SQL Server, Oracle and SQLite to any other. *See what changes on the way* lists the types that get another name and what cannot be carried over, before anything is made. Afterwards both sides are compared: the rows, the values of each column, and what the numbers add up to. A view whose query the other database does not take is kept in a report, to write it again. The database you move from stays as it is
- Test a backup: right-click a MySQL, MariaDB, PostgreSQL or SQL Server database, *Test a backup*. Storelight restores the file into a database made for the test, counts what arrived, compares it with the database now, and deletes it again
- Watch rows change live: with *Repeat* on, *Changes* below a table lists each row that came, changed or left, with the values before and after
- Bring over more from other tools: the scripts of DBeaver and the consoles and scratch files of DataGrip become saved queries, and the connections of MongoDB Compass are found too
- Copying tables to another kind of database now makes their foreign keys again as well
- AI tools for a team: each person connects their own Claude, Cursor or another tool to the server for teams with a key. A tool can never do more than its person, hidden columns stay hidden, and a person says yes to each change after seeing every row before and after. It can fill in the forms of the team too. The record says which tool did what
- The page of a team fits on a phone: answer a change, fill in a form, look at a table or the record, and add the page to the home screen

## 1.68 (28 December 2026)

- Storelight for teams: a server that you run with Docker, which everyone opens in a browser. You add the databases once, and nobody else needs a password. Say for each person who may read, who may change, who has to ask first, and which tables and columns stay hidden
- Changes that need a second person: a change runs once and is taken back, and someone else sees the reason and every row before and after. A yes saves exactly that, or nothing if the data has changed since
- A record of who ran what, why, and who said yes, with a way to take a change back. Queries, dashboards and notebooks are shared by the team. The [guide](docs/TEAMS.md) says how to start it
- Forms for people who don't write SQL: an administrator of a team writes a query with a name such as :city for each value, and others fill it in, also without any right to the database. A form that changes something shows every row before and after first, and can wait for a yes from someone else
- Rehearse a change: run an UPDATE, DELETE or INSERT, or several of them, and see every row before and after, also in the tables that foreign keys and triggers change along with it. It is taken back at once. *Save exactly this* then makes the change only if it still does the same, and it can be undone. When an AI tool asks to change something, you can rehearse it before you answer. For MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite and DuckDB
- Rules for each AI tool: say which connections one tool sees, how many rows it may change at once, which columns and tables it never sees, and at what hours it works. Changes are counted while they run, and taken back when they reach further. One rule can cover every tool that you do not know
- “Why is it slow right now?”: one look at a server that names the likely cause, such as a program that holds a lock, a query that takes most of the time, a table that is read from start to end, too many connections or a table that was changed today, with what to do about it. Right-click a connection, or open its activity
- Replay what an AI tool did: go through it step by step, with every statement, what it saw and what it changed, and undo from any step on. The button is on the MCP page
- Personal data: right-click a schema and choose *Personal data…* to see which columns hold something about people and which accounts can read them, and to keep them from AI tools. Enter an email address to find everything about one person in all tables, then save it, empty what is personal, or remove it, after seeing every row that changes
- Slowest queries: *Server activity* now also shows which statements took a server the most time since it began to count, how often they run, what stands out, and what would help. For MySQL, PostgreSQL, SQL Server, Oracle and ClickHouse

## 1.66 (28 December 2026)

- If you close the prompt of the keychain, Storelight now lets it come up again when a saved password is needed, and you can type the password instead. Until now it showed an error until you restarted the app
- Find databases: lists the database servers that run on this computer or in Docker, and opens one with a click. For a container, the user and password are the ones it was started with
- Copy a small piece of a database: take the newest 500 orders with their customers, products and items into a test database. Every row that they point at comes along, and personal data is replaced
- Where a column comes from: right-click a column of a result to follow it through queries and views to the tables, with every calculation on the way
- Where it is used: right-click a table or one of its columns to see the keys, views, routines, triggers, saved queries, dashboards, notebooks and schedules that read it

## 1.65 (27 December 2026)

- CouchDB: see databases as tables, filter and edit documents, write `_find` and other requests, read views, make indexes, import files, and use it with Ask AI and MCP
- Data checks: right-click a table and choose *Check the data…* to say what should always be true, such as that every order has a customer. Storelight suggests checks, counts the rows that break one, shows them, and can look again on a schedule and notify you
- Query review: likely mistakes are marked while you write, such as `= NULL`, a LEFT JOIN that WHERE undoes, or a date range that leaves out the last day, most with a change at one click. *Review* above a query also finds what is slow, tables without a fitting index, and things to know
- Hide personal data: one switch covers names, email addresses, phone numbers, card numbers and the like in every table, query, chart, dashboard and notebook, for when you share your screen. Exports and copied tables can get made-up values in their place, which are the same for one person everywhere, so tables still fit together. AI tools can get covered rows too
- Neo4j: see nodes and relationships as tables, edit them, write Cypher with suggestions, see how a query runs, and draw any result as a graph. Double-click a node to bring what it is connected to

## 1.64 (27 December 2026)

- Trino: browse every catalog, run queries that join several databases, read plans, make and change tables, import files, see and stop what runs, and use it with Ask AI and MCP
- InfluxDB 1, 2 and 3: see measurements as tables with the newest points first, write InfluxQL, Flux or SQL, draw charts, change and import points, and use it with Ask AI and MCP

## 1.63 (27 December 2026)

- Use your connections in a terminal, without opening the app: `npx storelight query Shop "SELECT …"`. It also reads CSV, Excel, JSON, SQLite and DuckDB files, runs saved queries, and writes ten formats
- Run a command before connecting: one that writes the password, such as those of 1Password and Vault, one that starts a VPN, or a tunnel that goes on while you are connected
- Use the keys of Vim in the editor, once you turn them on in Settings. `:w` saves, `:run` runs and `:format` formats
- Compare two DuckDB files, or two schemas of one, and get the SQL that makes them alike. Keep the structure of a DuckDB file and see what changed since
- When a server goes away in the middle of a statement, MySQL, MariaDB and PostgreSQL connections say so at once. Before, they could wait forever

## 1.62 (27 December 2026)

- *More ways to copy…* shows your rows in 19 formats before you copy them: tab-separated, CSV with the separator you choose, a text table, Markdown, HTML, JSON, JSON Lines, YAML, XML, SQL inserts, updates and deletes, a SQL query of the values, Python, JavaScript, PHP and others
- *View* below the rows shows them as cards, side by side to compare a few of them, or as text in JSON, YAML, CSV and other formats
- Keep columns in sight at the left while the others scroll, and choose taller rows for long values
- The value panel says what a value means: the time in a number, a UUID or an ObjectId, what a token (JWT) holds, and the text in Base64, hex or a web address

## 1.61 (27 December 2026)

- Snowflake: browse databases and schemas, run queries and scripts, read plans, make and change tables, import files, and use it with Ask AI and MCP. Sign in with an access token or a private key. It was tested against a server of our own and not yet against Snowflake's, so please report what does not work
- SQL Server: sign in with a Windows account or with Microsoft Entra, in your browser, with the Azure CLI or as an application, and connect to a named instance without its port. These sign-ins were tested against a server of our own and not yet against a real domain or Azure
- Copied cells arrive as a real table in spreadsheets, documents and mail, and numbers such as 007 or an account of 20 digits stay as they are
- ⇧⌘C copies with the column names, and *Copy* below the rows copies everything that is shown
- Copy rows as SQL updates, and the different values of a column as a list for `IN (…)`
- The result of testing a connection is always in sight
- Large values are copied in full, and a paste from one table to another keeps NULL apart from an empty text

## 1.60 (27 December 2026)

- BigQuery: browse datasets, run queries and scripts, import files, make tables, and use it with Ask AI and MCP. Sign in with a key file or with the Google sign-in of your computer. It was tested against a server of our own and not yet against Google's, so please report what does not work
- A BigQuery query that would read more than your limit is not run, Explain says what a query would read, and every result says what it did read

## 1.59 (26 December 2026)

- Compare two SQLite files, get the SQL that makes them alike, and see what changed in a file since you kept its structure
- Choose your own keyboard shortcuts
- When a query fails over a misspelled table or column, one click corrects it and runs the query again
- Export as an HTML page, XML or JSON Lines
- Generated passwords always hold small and large letters, digits and a sign, which some servers insist on

## 1.58 (26 December 2026)

- Join tables of different databases, such as MySQL with MongoDB, in one query
- Installers for macOS, Windows and Linux that need no Node.js
- Sign in to MySQL, MariaDB and PostgreSQL on Amazon RDS and Aurora with AWS (IAM) instead of a password
- Connect through a SOCKS5 or HTTP proxy, also to an SSH server
- Start-up SQL for every new session of a connection
- Pictures in cells are shown, and any value can be saved as a file
- Several cursors in the editor. ⌘D now selects the next same word, and ⇧⌘S saves a query
- The guide, this list and a way to report a problem are in the Help menu
- Dialogs start where you type, and nothing is cut off in a narrow window

## 1.57 (25 December 2026)

- Show the places in a result on a map, without sending them to a map service

## 1.56 (25 December 2026)

- Keep the structure of a database, see later what changed, and save the changes as a migration
- Find words in the names of tables and columns, and in the code of views and routines
- Names in the answers of Ask AI are checked against your database

## 1.55 (25 December 2026)

- The editor marks tables and columns that your database does not have, and fixes them with one click
- Hold the pointer over a name to see what it stands for

## 1.54 (25 December 2026)

- Undo also takes out added rows
- A report of what AI tools did

## 1.53 (25 December 2026)

- Undo an `UPDATE` or `DELETE` that you ran in a query tab
- Several changes of an AI tool with one approval

## 1.52 (25 December 2026)

- Live messages of Redis, PostgreSQL and MongoDB

## 1.51 (25 December 2026)

- Bring connections over from DBeaver, TablePlus, DataGrip, MySQL Workbench and pgAdmin
- Pivot tables
- Compare a result with an earlier one, or with another server

## 1.44 to 1.50 (24 December 2026)

- Oracle, DynamoDB, Cassandra, ScyllaDB, Elasticsearch, OpenSearch and DuckDB

## 1.43 (24 December 2026)

- Share queries, notebooks and dashboards through a folder or Git repository
- Build a query by clicking
- Notebooks

## 1.42 (24 December 2026)

- Two tabs side by side
- Limits and undo for AI tools, and other MCP tools in Ask AI

## 1.41 (24 December 2026)

- Schedules, descriptions of tables, and columns that AI tools cannot see
- Undo after saving

## 1.35 to 1.40 (23 and 24 December 2026)

- Dashboards with filters, alerts and PDF, and cards that AI writes
- Check-up of keys and indexes, and snippets
- Faster queries with AI, timed before you trust them

## Before 1.35 (December 2026)

- MySQL, MariaDB, PostgreSQL, SQLite, SQL Server, MongoDB, Redis, Valkey and ClickHouse
- Ask AI, and an MCP server that asks before a change
