# Storelight guide

Everything Storelight does, and where its limits are. For a short introduction, see the [front page](../README.md).

## Features

### Getting connected

- **Connections:** direct or through an SSH server (password, key file or agent), with optional TLS and certificate checks. Passwords are encrypted with a key kept in the system keychain. If you close the prompt of the keychain, it comes up again when you next need a saved password, or you can type the password instead. Group them in folders. Paste a `clickhouse://`, `bigquery://`, `snowflake://`, `trino://`, `influxdb://`, `couchdb://`, `neo4j://`, `redis://`, `mongodb://`, `mysql://`, `mariadb://`, `postgres://`, `sqlserver://` or JDBC URL, a `Server=…;Database=…` connection string, or a whole `DATABASE_URL=` line, to fill in the form.
- **Find databases:** choose *Find databases* on the start page. Storelight asks Docker (also OrbStack, Colima, Rancher Desktop and Podman) which containers hold a database, and says hello on the ports that databases usually have on this computer. *Connect* adds one and opens it. For a container, the user and password come from the settings it was started with. A container whose port is not open to your computer is listed with the reason. Nothing outside of this computer is searched.
- **AWS sign-in:** for MySQL, MariaDB and PostgreSQL on Amazon RDS and Aurora, tick *Sign in with AWS (IAM) instead of a password*. Storelight makes a new short-lived token from your AWS profile for each connection, also from one that signs in with `aws sso login`. The database user must be allowed to sign in this way, and the connection has to be encrypted.
- **Proxies:** connect through a SOCKS5 or HTTP proxy, with a user name and password if it asks for one. An SSH server can be reached through the proxy too.
- **Command before connecting:** let a command of this computer do something first. It can write the password, as `op read "op://Work/Shop/password"` of 1Password or `vault kv get -field=password secret/shop` do. It can prepare something and end, such as `wg-quick up office`. Or it can go on until you disconnect, such as `ssh -N -L 3306:db.internal:3306 bastion` or `cloud-sql-proxy`; then Storelight waits until the host and port of the connection answer. It runs in your own shell, and a password that it writes is never kept.
- **Start-up SQL:** write statements that every new session of a connection runs first, such as `SET time_zone = '+05:30';`. When they fail, the connection does not open and you see why.
- **Bring over connections:** choose *Bring over connections* on the start page, or *Bring Over Connections…* in the File menu, to add the ones you have in DBeaver, TablePlus, DataGrip, MySQL Workbench, pgAdmin (from a file that it exports) or PostgreSQL's `pg_service.conf`. Storelight looks in the usual places, or you choose the file. Passwords are not taken, so you enter each one when you connect. Connections that Storelight cannot open are listed.
- **Sample data:** *Try sample data* on the start page makes a small shop with made-up customers and orders, to look around in.
- **Data files:** choose *Query a file* on the start page, or *Query Data Files…* in the File menu, to use SQL on CSV, Excel (.xlsx) and JSON files. Pick several to join them. Each file, and each sheet of a workbook, becomes a table in a SQLite database that Storelight keeps for them, with column types chosen from the values. The files are only read, so later changes to them do not show, and changes you make to the tables never reach the files. Removing the connection deletes that database.

### Each kind of database

- **SQLite:** open a database file, or create one. Nothing has to be installed.
- **DuckDB:** open a `.duckdb` file, or create one. Edit rows, design tables with indexes and comments, create and run macros, read query plans, check a schema up, and copy tables to and from your other databases. In a query you can also read files, as in `SELECT * FROM 'sales/*.parquet'`. AI tools cannot: they see only what is in the database. DuckDB lets one program at a time use a file for writing, so Storelight lets go of it when you disconnect, or about half a minute after your last query.
- **MongoDB:** servers, replica sets and Atlas (`mongodb+srv://`). Documents show as rows, with a column for every field. Filter by field or with a MongoDB filter, edit values and lists, and review the commands before they are saved. A query tab takes the commands of MongoDB's shell, such as `find`, `aggregate` and `updateMany`, and its results can be charted and exported. A value that has another type than the rest of its column is shown like `NumberInt(5)`. Import and export CSV, Excel and JSON.
- **Redis and Valkey:** keys are grouped by the pattern of their names, such as `user:*` and `user:*:cart`. A group of hashes shows as a table with a column for every field, and other keys show their type and value. Filter by name, type, time to live or value, edit values, fields and times to live, and rename keys. The commands are shown before they run, and nothing is saved when someone else changed a key in the meantime. A query tab takes one command on each line, as in `redis-cli`.
- **Cassandra and ScyllaDB:** browse keyspaces, tables, materialized views and functions, page through tables of any size, and write CQL with suggestions, `BEGIN BATCH … APPLY BATCH` and `CONSISTENCY QUORUM`. Lists, sets, maps, tuples, vectors and your own types are shown and edited as they are written in a query, such as `{'a': 1}`. An edit is saved only if the value is still the one you saw, and never brings back a row that someone deleted. Filters offer what Cassandra can do: it has no “not equal”, no search inside a text, and sorts only by the clustering key within one partition. A filter that is not on the key reads the whole table, so be careful with large ones. Counters, static columns and views are changed with a query. The app talks only to the server you name, so the rest of the cluster need not be reachable. Connecting to DataStax Astra with a secure bundle is not supported.
- **DynamoDB:** enter a region such as `ap-south-1` to reach AWS, or a host for DynamoDB Local. Sign in with an access key, or leave it empty to use a profile of the AWS command line tool, also one that signs in through a browser with `aws sso login`. Items show as rows, with a column for every attribute found, and sets, lists and maps are edited as JSON. Changes are saved together or not at all, up to 100 at a time, and only if the values are still the ones you saw. A query tab takes PartiQL, such as `SELECT * FROM "orders" WHERE "customer" = 'Asha'`, and every operation of DynamoDB written as its name and its JSON, such as `Scan { "TableName": "orders", "Select": "COUNT" }`. `BEGIN` and `COMMIT` make several changes one transaction. AWS charges for what is read: a filter that does not name the partition key of the table or of an index reads the whole table, and so do counting and exporting, which reads it twice. Opening a table reads up to 100 items to find its columns.
- **Elasticsearch and OpenSearch:** browse indices, aliases and data streams, filter with words such as `status:paid AND total:>100` or with a query in JSON, and edit documents. A query tab takes requests as the console of Kibana does, such as `GET /orders/_search` with its body on the next lines, and also SQL and, on Elasticsearch, ES|QL. Aggregations come back as rows, so they can be charted. Import a file as a new index, export every document of a search, and see or stop running tasks. Sign in with a user name and password, or leave the user empty and give an API key. A search shows its first 10,000 documents, and changes are saved one after the other, because the server has no transactions.
- **ClickHouse:** browse, filter, export and query tables, import files, create tables and change their columns, read query plans, and see or stop what the server is running. It is reached over HTTP, on port 8123 or 8443. Rows are changed with a query, because ClickHouse tables have no unique keys.
- **BigQuery:** sign in with the key file of a service account, or with the Google sign-in of this computer (`gcloud auth application-default login`). Browse the datasets of your project, and of others such as `bigquery-public-data`. Google charges by what a query reads, so each connection has a limit, 10 GB unless you choose another. A query that would read more is not run, also when an AI tool asks for it. *Explain* says what a query would read before you run it, and every result says what it did read. Looking through a table without a filter costs nothing. Lists and records are shown as JSON. Rows are changed with a query, because BigQuery does not check its keys. A script with variables, temporary tables or a transaction is sent as one. Reading the names of all columns, for suggestions in the editor, is a small query of its own for each dataset, which Google counts as 10 MB. **This is new, and was tested against a server of our own and not yet against Google's, so please report what does not work.**
- **Snowflake:** enter your account (such as `myorg-myaccount`, or the address of its web page) and sign in with a programmatic access token, or with your user name and the file of a private key. Password, browser and single sign-on do not work here. Browse databases, schemas, tables, views, functions and procedures, run queries and scripts, read query plans, make and change tables, import files, and see or stop what runs. Looking at the list of tables and their columns needs no warehouse, but reading rows does, and Snowflake charges for the time it runs. Snowflake keeps nothing between two runs, so variables, temporary tables and transactions have to be run together with the statements that use them. *USE* is remembered for its tab. Times with a time zone are shown with it, and `TIMESTAMP_LTZ` in UTC. Rows are changed with a query, because Snowflake does not check its keys. To be sure that nothing can be changed, choose a role that may only read. **This is new, and was tested against a server of our own and not yet against Snowflake's, so please report what does not work.**
- **Trino:** enter a user name, and a password or an access token if the server wants one. For a token, leave the user name empty. Both are only sent over an encrypted connection. Each catalog is shown as a database, and one query can join tables of several: `catalog.schema.table`. Browse, run queries and scripts, read query plans, make and change tables where the catalog allows it, import files, and see or stop what runs. Settings, prepared statements and transactions stay with their tab. Signing in through a browser (OAuth), certificates and Kerberos do not work here. Starburst speaks the same language and has not been tried.
- **InfluxDB:** versions 1, 2 and 3. Enter a user name and password for version 1, or leave the user name empty and enter a token for 2 and 3. Measurements are shown as tables with the newest points first. Write InfluxQL on any version, Flux on 2, and SQL on 3, and draw the result as a chart. Points are written in the line protocol after the word `INSERT`, one on each line. A point is known by its time and its tags: writing one with the same time and tags changes it, and an import does the same to points that are there already. When a new measurement is made from a file, the first date becomes the time, short texts become tags and the rest become fields. Version 3 cannot delete single points. InfluxDB Cloud has not been tried.
- **CouchDB:** each database is shown as a table with its documents as rows. Only an admin may list the databases, so anyone else enters the name of one in the form. Write requests as in the documentation of CouchDB, such as `POST /orders/_find` with its body below, read views, and make indexes and design documents. To sort by a field, CouchDB needs an index on it. `PATCH /orders/id` is an addition of Storelight, because CouchDB only takes whole documents: it reads the document, changes the fields you name and writes it back. An edit is refused when the document has changed since you loaded it. Leave the user name empty to sign in with a token (JWT), which has not been tried on a real server. Cloudant has not been tried.
- **Neo4j:** version 5.19 or later, through the port of its web page (7474, or 443 on Aura). A `neo4j://` or `bolt://` address fills in the form, and its port 7687 is changed to the right one. Each label is shown as a table under `nodes`, and each type under `relationships`. Edits are saved in one transaction and refused when a value has changed since you loaded it. When a result has nodes, **Graph** draws up to 500 of them: drag them, pick one to see its properties, and double-click it to bring up to 50 of its neighbours. The diagram shows which labels are connected by which types. AI tools can only read with `MATCH` and similar, without procedures that could change something or `LOAD CSV`. When tables or columns are hidden from AI, a query has to name the labels it reads. Aura and clusters have not been tried.
- **SQL Server:** T-SQL scripts with `GO` and variables, tables, views, routines, triggers, plans and server activity. Sign in with a SQL Server user, a Windows account, or Microsoft Entra: in your browser, with the Azure CLI (`az login`), or as an application. For a named instance, write `host\INSTANCE` and leave the port. Users, roles, rights, comparing and backups work too.
- **Oracle:** version 12.1 and later, with nothing else to install. Connect with a service name or a SID, or paste a JDBC address, `user/password@host:port/service` or an entry of `tnsnames.ora`. Browse and edit tables, design them, and create, edit and run views, functions, procedures, packages and triggers. A script can hold PL/SQL blocks that end with `/`, and the lines `EXEC`, `DESC` and `SET SERVEROUTPUT ON` that SQL*Plus knows. What a block prints with `DBMS_OUTPUT` appears below it, and a routine that does not compile says why and where. Names written in small letters mean capitals, as in Oracle itself. Users and rights, comparing two schemas and backups work too. Add `as sysdba` after the user name to connect with that right.

### Browsing and editing

- **Tables:** browse, sort, filter and page. Edit, add and delete rows, then review the SQL before it is saved. Follow foreign keys in both directions, filter from the right-click menu, and paste a block from a spreadsheet.
- **Views:** *View* below the rows shows them as a table, as cards, or as text in JSON, YAML, CSV and other formats. *Rows side by side* turns the table around, so that a few records can be compared; select them first, and choose *Only what differs*. In the table, right-click a column to keep it in sight at the left, and choose *Taller rows* in *View* to read long values.
- **Value panel:** *Value* shows one value in full, or its whole row. It also says what a value means: the time in a number, a UUID, a ULID or an ObjectId, what a token (JWT) holds, and the text in Base64, hex or a web address. The signature of a token is not checked.
- **Copying:** ⌘C copies the selected cells. A spreadsheet, a document or a mail gets a real table, in which 007 stays 007, and a text editor gets plain text. ⇧⌘C adds the column names. Right-click, or choose *Copy* below the rows, for CSV, JSON, SQL inserts, SQL updates, Markdown, or the different values of a column as a list for `IN (…)`. *More ways to copy…* shows the rows in every format before you copy them, such as a text table, YAML, XML, SQL deletes, a SQL query of the values, Python, JavaScript and PHP, with the separator and the word for NULL that you choose. A value that is too large to show is read in full first, up to 50 at a time, when its row has a key. Pasting into another table of Storelight keeps NULL apart from an empty text.
- **Rows:** *Value* below a table shows the selected value in full, or its whole row as a form that you can edit. ⌘F finds words in the rows shown, and ⌘Z takes back edits before you save them. Right-click a column's name to sort by it, hide it or fit it to its values. *Lower rows* in Settings fits more on the screen.
- **Edit results:** change, add or delete rows directly in the result of a query on one table that includes its key, then review the SQL before it is saved.
- **Undo after saving:** puts edited, deleted and new rows back as they were, from the message or with Undo save. It works for the SQL databases, for up to 20 saves of a table while the app is open. When someone changed a row after you, nothing is put back.
- **Pictures and files in cells:** choose *Value* below a table to see the picture that a cell holds, such as a PNG, JPEG, GIF or WebP. Large values are read in full when you ask. *Save as a file* keeps the bytes as they are.
- **Find:** right-click a database and choose *Find…* to look for an email, a number or a name in every column of every table, then open the matching rows. Very large tables are left out unless you ask for them. Choose *Names and code* to look for a word in the names of tables and columns and in the SQL of views, routines and triggers, for example before you rename a column.
- **Sidebar:** right-click a table to keep it at the top of its list. Databases that belong to the server itself are in one group at the end. The filter leaves only what matches, and the arrow keys go through the list.
- **Selected cells:** select numbers in any table or result to see their sum, average and range below it. The sum is left out when it would be too large to be exact.
- **Column summary:** right-click a column and choose *Summarize column* to see how many values are empty or different, the lowest, highest and average, and the most common ones. Click a value to show only its rows. A filter on the table counts here too. In a query result, only the rows shown are counted.
- **Personal data:** **Hide personal data** in Settings, under **View** below any rows, or in the search (Ctrl+K), covers names, email addresses, phone numbers, addresses, dates of birth, card and account numbers, official numbers, network addresses, passwords and tokens. They are found by the names of columns, inside JSON by the names of fields, and by how values look. Right-click the name of a column to add it or to leave it out, which then holds for every table with a column of that name. What is covered cannot be edited, and is copied covered. Queries, filters, the search in all tables, live messages and the comparison of tables are not covered. **Replace personal data** in the Export menu, and when tables are copied to another place, writes made-up values instead. One person gets the same made-up values every time on this computer, and values that must be unique stay unique. Free text such as notes is not looked through, except when all of it is an email address, so read a file before you give it to someone.
- **Imports:** CSV, Excel (.xlsx) and JSON files into a table, or into a new table whose column types are chosen from the values. Every row is added, or none, except on ClickHouse, BigQuery, Snowflake, Trino, InfluxDB, CouchDB, Cassandra, DynamoDB and Elasticsearch, where those before a failure stay. Cassandra also writes over a row whose key is already there. In Redis each row becomes a hash, and a file that was exported from Storelight goes back in with the same keys and types. Keys that exist already are never replaced.
- **Exports:** CSV, Excel, JSON, JSON Lines, SQL inserts, a Markdown table, an HTML page or XML. In Excel, dates are real dates, and numbers too long for it stay exact as text. Whole tables and query results stream to disk, so size is not limited by memory.

### Writing queries

- **Queries:** an editor with completion from your own schema, several results per run, stop, formatting, manual transactions, history, saved queries, and tabs that survive a restart. Write `:name` in a query to be asked for its value each time. Explain shows the query plan as a tree, marks the slowest step, and can run the query to measure it.
- **Autocomplete:** the editor suggests the tables, views, columns, databases and functions of your own database, going by where the cursor is. Columns come from the tables in the statement, also when you write `FROM` later, and an enum's values are offered inside quotes. Names get quotes only when they need them. Press ⌃Space to see the list at any time.
- **Joins:** after `JOIN`, the editor suggests the tables that a foreign key links to, with the whole `ON` condition.
- **Likely mistakes:** the editor also underlines what a server runs without complaint but most likely gives another answer than you want: `= NULL`, `AND` between the new values of an UPDATE, a value alone after OR, a LEFT JOIN that WHERE turns into an INNER JOIN, tables with nothing to join them, a date range that leaves out most of its last day, and text compared with a number. Hover to read why, and change it with one click where there is one clear way. *Review* above a query lists the same for the statement at the cursor or the selection, together with what is slow, what is good to know, and large tables where no index begins with a column that you compare. It is a list of known mistakes and not a proof, so it can miss some. *Ask AI for a review too* sends the query to Ask AI. The question before a change to data names these mistakes as well.
- **Names that do not exist:** the editor underlines a table or column that your database does not have, and one click changes it to the name you most likely meant. In PostgreSQL and Oracle it also says when only the capitals are wrong, as in `createdAt`, which needs quotes there. When a query fails over such a name, a button below the error corrects it everywhere in the statement and runs it again. Nothing is marked when Storelight cannot be sure, such as a column of a subquery or a table in a schema that it has not read. It works for the SQL databases, and can be turned off in Settings.
- **What a name stands for:** hold the pointer over a table, its short name or a column in a query to see its columns and their types. ⌘-click (Ctrl-click) opens the table.
- **Several cursors:** ⌘D selects the word at the cursor, and each further press the next place where it stands, so that you change them all at once. ⌥⌘↑ and ⌥⌘↓ add a cursor in the line above or below, and dragging with ⌥ held selects a block.
- **Build a query:** press *Build* above the editor to make a SELECT by clicking. Choose a table, add the ones that a foreign key links to it, click columns, and count, sum or group them by day, month or year. Add conditions, also on the sums. The SQL is written as you go, *Try it* shows the first rows, and pressing *Build* again goes on from where you were. It works for the SQL databases and ClickHouse.
- **Saved queries** are listed by connection, the one in front first, and can be renamed. Right-click a connection to duplicate it. Its password is not copied.
- **Snippets:** give a saved query a short name with the lightning button beside it, and type that name in any editor to put the query there. Parts written as `${name}` are filled in one after the other with Tab. A few are built in: `sel`, `cnt`, `dup`, `ins`, `upd` and `cte`, at the start of a statement.
- **Before a risky statement runs,** you see how many rows it would change and the first of them. Ask AI can check a statement for mistakes first.
- **Undo a statement:** after an `INSERT`, `UPDATE` or `DELETE` in a query tab, *Undo this change* below it puts its rows back, or takes the new ones out, for up to 1,000 rows and while the app is open. You see the SQL first, and nothing happens when someone changed one of the rows in the meantime. It needs a primary key, and does not cover rows that an `INSERT` takes from a query, an `INSERT` with `ON CONFLICT` or `RETURNING`, scripts of more than 10 statements, or transactions that you commit yourself. To do this Storelight reads the rows before and after the statement, unless finding them takes over two seconds. What a trigger or a cascade did in other tables stays. Turn it off in Settings if you do not want it. It works for the SQL databases except ClickHouse.

### Working with results

- **Combine data of different databases:** choose *Combine with other data…* in the menu of a table, or below any result under *Export*, and do the same with a table or result of another database. Their rows are copied into one place on your computer, a SQLite database, where one query can join them. Storelight writes a first join when it finds columns that belong together. To bring the copies up to date, right-click that place and choose *Read its tables again*. A table can hold up to a million rows, and nothing is written to the databases they come from.
- **Charts:** draw any result as bars or lines, combine rows by sum or average, split by a column, and copy the chart as an image.
- **Maps:** when a result has places, choose *Map* below it to see them. Storelight finds columns such as `lat` and `lon`, and shapes as MySQL, PostGIS, SQL Server, MongoDB and Elasticsearch keep them, or as text or GeoJSON. Colour the places by another column, point at one to see its row, zoom with the wheel, and copy the map as an image. It draws the outline of the land from the app itself, so your places are never sent to a map service. There are no streets or borders.
- **Pivot tables:** choose *Pivot* below the result of a query to group its rows by one or two columns, with the values of another column across the top. Show the number of rows, or the sum, average, lowest or highest of a column. Dates can be grouped by day, month or year. Sums are exact, also for very large numbers. Save the table as an Excel file. It is made from the rows shown, and can read up to 100,000 of them.
- **Compare results:** run a query again, or on another connection, and choose *Compare* below the result to see which rows are new, gone or different, with the old and the new value side by side. Rows are matched by a column that tells them apart, and you can pick another. A tab keeps its last five results for this while it is open, except those with over 500,000 values.
- **Repeat:** *Repeat* below a table or result reads it again every few seconds and marks what changed, and a chart moves along. It waits while you have unsaved changes or look at another tab, and is not kept in History.
- **Schedules:** run a query at set times. Choose the alarm clock below a result, pick the days or the interval, and get a notification, a new Excel, CSV or JSON file, or both. It can also stay quiet until there are rows, until there are none, or until a number is too high or too low. Schedules run while Storelight is open, can only read, and need a saved password or an open connection. Turn on *Keep running in the menu bar* (*tray* on Windows and Linux) to close the window and let them go on.

### Dashboards and notebooks

- **Dashboards:** choose *Pin* below the result of a query to put it on a page as a number, a chart or a table. One page can hold results from any of your connections, up to 50 of them. Drag a card by its title to move it, and use its menu to change how wide it is and what it shows. *Repeat* runs every card again while the page is in front. A card holds one query that reads, and shows up to 5,000 rows. Dashboards are kept on your computer, without the rows, and connect when you ask for it after a restart.
- **Dashboard filters:** write a name such as `:city` in the query of a card, or pin a query that asked you for a value, and it becomes a filter above the cards. Cards that use the same name share its value. A filter takes text, a number or a date. Cards wait while it is empty, or get `NULL` if you choose that, so that `WHERE :city IS NULL OR city = :city` shows everything.
- **Dashboard alerts:** choose *Set an alert* in the menu of a number to be told when it goes above or below a limit. You are told once, and again after the number was back. It is checked each time the dashboard repeats, also behind another tab, as long as Storelight is open with that dashboard in a tab and its database connected.
- **Dashboards as PDF:** the download button saves the page as one sheet with everything on it. Tables show the rows that are on the screen.
- **Dashboards with AI:** *Write with AI* on a dashboard makes cards from a sentence, such as *sales this month and what sells best*. Storelight runs each query to check it, only if it is a plain read, and has a failing one corrected once. You see what each card found and its query, and choose which to add. The AI service gets your request, the names, types and comments of tables and columns, the titles of cards already on the page, and the server's error when a query fails. The rows stay on your computer.
- **Ask AI about a card:** choose *Ask AI about this* in the menu of a card and say what you want to know. You decide whether the rows it shows go along. When Ask AI may run queries on that connection, it also looks at the data behind the card.
- **Notebooks:** a page of text and queries, with the result of each query below it as a table or a chart. *Run all* runs it from top to bottom and stops at the first failure. Text is written in Markdown. Results are not kept, so run it again after opening it. Save or copy a notebook as Markdown with its results, or open a Markdown file as a notebook: each `sql` block becomes a query. *Write with AI* adds the text and the queries for a question, and runs none of them.
- **Share through a folder:** choose *Share* beside a saved query, notebook or dashboard to keep it as a file in a folder that others use too, such as a Git repository or a synced drive. Queries are `.sql` files, notebooks are Markdown and dashboards are JSON, so changes can be read in a review. Files name a connection and never hold its address or password: everyone needs a connection with that name of their own. Storelight reads the folder each time you open a list, and never runs Git, so pull and commit as you always do. If someone else changed a file since you opened it, theirs stays: a notebook goes on as your own copy, and a query asks first.

### Designing and comparing

- **Structure:** create and change tables, with their columns, indexes and foreign keys. The SQL is shown before it runs. Rename, empty or drop from the sidebar.
- **Diagram:** right-click a database or schema to see its tables and how they are linked. Drag the tables where you want them, and they are there again the next time. Copy it as an image or as Mermaid.
- **Views, routines, triggers and MySQL events:** right-click to create, edit, run or drop them. Run asks for each argument. Editing opens a script that replaces the old version.
- **Check-up:** right-click a database or schema of MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, SQLite or DuckDB and choose *Check up…*. It lists tables without a primary key, foreign keys without an index, indexes that do the same work as another or that nothing has used, counting columns that are running out of numbers, MyISAM tables, old rows and unfinished indexes in PostgreSQL, and the largest tables. It reads only what the server knows about its tables. *Show SQL* opens the statement that fixes something in a query tab, and nothing changes until you run it. Which indexes are used comes from the server's own counts, which MariaDB keeps only when its performance schema is on and SQLite never keeps.
- **Compare:** right-click a database and choose *Compare with…* to see how its tables, views, routines and triggers differ from another one, such as staging and production. Storelight writes the SQL that makes them alike, and nothing changes until you run it. It works for MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, and SQLite and DuckDB files. Partitions, events, rights, and the user that something belongs to are not compared. On PostgreSQL, a view that is in the way of a change is dropped and made again, and if any part fails, none of it happens. On SQL Server, neither are XML, spatial and full-text indexes, storage settings, and the default collation of the database, and changes to temporal, partitioned and memory-optimized tables are left for you. On Oracle, right-click a schema. Sequences, synonyms, types and materialized views are not compared there, and each statement counts at once, so a change that fails part of the way keeps what came before it. SQLite can change little about a table that exists, so Storelight makes such a table again, copies its rows and puts it in place of the old one, all in one transaction. Virtual tables, such as those for full-text search, are left for you there. For DuckDB, right-click a schema. Storelight changes a table in place where DuckDB can and makes it again where it cannot, all in one transaction. A table that others refer to can only get new columns and defaults there, and named types are not compared.
- **What changed:** right-click a database and choose *Keep this structure…* to remember what its tables, views, routines and triggers look like now. Later, *See what changed…* lists what is new, changed or gone since then. *Save as a migration* writes the SQL that makes the same changes to another database that still looks like it did. To put something back, press *Swap* first. Kept structures stay on your computer and hold no rows, so a dropped table comes back empty. This works for the same databases as *Compare*.
- **Compare rows:** right-click a table and choose *Compare rows with…* to see which rows are missing, different or extra in another table of the same kind of database. Rows are matched by primary key, and you choose which columns count. Storelight writes the SQL in one transaction, and rows are only deleted when you ask for it. It handles up to 5 million rows, and lists up to 20,000 that differ.
- **Copy tables:** copy one table or many, with their rows, to another connection. Between two databases of the same kind the copy is exact. On SQL Server that needs the types and functions a table uses to exist there too. Otherwise the types are translated, and you are told what was left out, such as foreign keys. Each table is copied in full or not at all.
- **Copy a small piece:** right-click a table and choose *Copy some rows with what belongs to them…*, for example to get the newest 500 orders into a test database. Every row that they point at comes along, such as their customers and products, and so on until no key leads nowhere. With the box ticked, rows that point at them come too, such as the items of an order. You can add a condition, and see how many rows of each table will be copied before you start. Names, email addresses and the like are replaced unless you say otherwise. Rows are followed through foreign keys inside one schema, and where a column has none, through its name, such as `customer_id`. A piece can have up to 200,000 rows.
- **Where a column comes from, and where it is used:** right-click the head of a column in a result and choose *Where it comes from…*. Storelight follows it through inner queries, WITH, UNION and views to the columns of the tables, and shows how it is worked out at each step. Right-click a table, a view or a column of one and choose *Where it is used…* for the foreign keys, views, routines and triggers of that schema, and your saved queries, dashboards, notebooks and schedules that read it. It reads the text of these and runs nothing. SQL that a routine builds at run time, and queries inside your own programs, are not found. Works for SQL databases, ClickHouse, BigQuery, Snowflake and Trino.
- **Data checks:** right-click a table and choose *Check the data…*. A check says what should always be true: a column is filled in, has no value twice, is one of a list, lies between two values, is an email address, exists in another table, or has something new, or the table has enough rows or keeps a condition that you write in SQL. *Suggest checks* offers those that the first 1,000 rows keep. *Check now* counts the rows that break each one, and *Show the rows* opens them as a query. *Run on a schedule…* looks again at set times and notifies you with what is wrong. The schedule follows when you change the checks. Every check reads the table, so choose quiet times for a large one. Works for SQL databases, ClickHouse, BigQuery, Snowflake and Trino, of which the last three were not tried against a real server.
- **Test data:** right-click a table and choose *Fill with test data…*. Storelight suggests something for each column from its name, type and links, such as names, prices, dates, or rows of another table, and shows examples before you add up to a million rows. Unique values stay unique, and either all rows are added or none. It does not read check constraints, so set the limits yourself where a table has them.
- **Descriptions:** write what each table and column means, or let AI write a first version, and save them as comments in the database or as a document. AI gets names and types, and no rows.

### Running a server

- **Back up and restore:** right-click a database. MySQL and MariaDB are saved as one SQL file with tables, rows, views, triggers, routines and events. SQL Server 2017 or later is saved as one SQL file too, and Storelight restores it in full or not at all. It leaves out filegroups, compression and other storage settings, and refuses databases with something it cannot save, such as memory-optimized or temporal tables, rather than leave it out. For those, use the server's own `BACKUP DATABASE`. SQLite and DuckDB are saved as a copy that is safe to take while the file is in use. PostgreSQL uses its own `pg_dump` and `psql`, which must be installed and at least as new as the server. On Oracle, right-click a schema: it is saved as one SQL file with its tables, rows, sequences, synonyms, views, triggers, routines and packages, all from the same moment, and can be restored into a schema with another name. Oracle saves each step of a restore at once, so one that fails leaves what it had already made. Schemas with something else in them, such as materialized views, types of their own or partitioned tables, are refused, and Oracle's `expdp` is the way for those. Storage settings and rights are left out. Restoring also accepts files from `mysqldump`, and `.gz` files.
- **Users and rights:** right-click a connection to create users and roles, change passwords, lock or remove accounts, and choose what each may do on a server, database, schema or table. The SQL is shown before it runs. Rights on single columns, routines and single PostgreSQL tables are left to SQL. On Oracle, connect as `SYSTEM` or as another user who may see all accounts. Removing a user there works only once its tables are gone.
- **Server activity:** right-click a connection to see what the server is running, who waits for whom, and to stop a query or close a connection. MongoDB shows running operations and transactions that were left open, and Redis shows its clients.
- **Live messages:** right-click a Redis or PostgreSQL connection and choose *Live messages* to see what programs send with `PUBLISH` or `NOTIFY` as it comes in, and to send one yourself. For MongoDB, *Live changes* shows each change to the documents of a database, which needs a replica set or Atlas. Filter what came in, or save it to a file. A tab keeps the last 5,000 messages.

### AI

- **Ask AI:** get a query from plain words, and have one explained, fixed or made faster, next to the editor.
- **Other tools for Ask AI:** connect other MCP servers, by a command or an address, so that an answer can go into a ticket or a document. Ask AI asks you before each use of a tool, and shows what it sends, until you choose to always allow that tool.
- **MCP:** a built-in MCP server, so Claude, Cursor and other AI tools can use the connections you choose, build dashboards and check up a database.

### Tabs and updates

- **Tabs:** drag them into the order you like, right-click one to close the others or to duplicate a query, and bring back a closed one with ⇧⌘T. A tab that was closed with unsaved changes comes back without them. Queries and tables are open again when you start Storelight, and a table connects when you ask for it.
- **Two tabs side by side:** right-click a tab and choose *Show at the side*, drag it to the right half, or press Cmd+\ (Ctrl+\). Commands go to the side that you used last.
- **New versions:** an Update button appears when a newer version is on npm. To find out, the app asks npm once a day and sends nothing about you or your databases. You can turn this off in Settings.

## How it protects your data

- Numbers and dates are shown exactly as the server sent them. `BIGINT` and `DECIMAL` values are never rounded.
- Row changes run in one transaction. If a row was changed by someone else after you loaded it, nothing is saved and you are told.
- Tables without a primary key or a unique, non-null key cannot be edited.
- Each tab has its own server connection, so a transaction or a slow query in one tab does not affect another.
- A connection marked *Production* asks before every write, and asks you to type its name before anything destructive.
- A *Read-only* connection blocks writes in the app and also sets the server session to read-only, which SQL Server and Oracle do not offer. This prevents accidents. For a hard guarantee, use a database account without write permission.
- The history stays on this computer, and passwords in `CREATE USER` and similar statements are hidden.

## Ask AI

Press *Ask AI* above a query, or ⌘I. It suggests a few questions that fit your tables, and *Run it* puts an answer in the editor and runs it. Drag its edge to make it wider. Choose a service the first time:

| Service | What you need |
|---|---|
| Claude | An API key from platform.claude.com. Claude Opus 5.6, the model that is filled in, needs an organization that keeps data for 30 days. With zero data retention, choose another model. |
| OpenAI | An API key from platform.openai.com |
| Ollama | Ollama running on this computer, with a model. Nothing leaves the computer. |
| Another service | An address that works like the API of OpenAI, such as OpenRouter, LM Studio or a server of your company |

- Write a comment in the editor, such as `-- unpaid orders by customer`, and press ⇧⌘I. The query is put below it, for you to read and run. Above a query that is there already, the comment says how to change it.
- *Explain with AI* under a query plan puts the plan in plain words. *Write with AI* in the filter of a table turns words into a condition, which is used after you press Apply.
- *Make it faster with AI* under a query plan looks for a new index or another way to write the query. Storelight times your query and each rewritten one, up to three times and for 30 seconds at most, and tells you whether a rewrite returns the same rows. Up to 5,000 rows can be compared, in any order. It creates an index only when you press *Create and time it* and confirm, and can remove it again. The service gets the query, its plan and time, and the names, types, comments and indexes of the tables, but no rows.
- *What to do first* on a check-up puts its findings in order for your database. The service gets the findings with the names, sizes and row counts of the tables, and the names, types and comments of columns.
- Nothing is sent before you ask something. The service that you chose bills your own account.
- With a question go the names, types and comments of tables and columns, the query at the cursor, and what was said before in the same panel. After an error, *Fix with AI* also sends what the server said, and that can quote a value. Rows are not part of it, unless you allow queries as described below, or tick the box that sends the rows too for the result that is shown. The next result starts without the tick.
- *Let it run read-only queries here* is off until you tick it, separately for each connection. Ask AI can then look for an answer in the data by itself, with up to 12 queries for one question. The rows they return, 100 at most for each query, go to the service. Each query is shown with the answer and kept in History. Statements that change data are refused, and no query runs longer than 30 seconds. Choosing another service turns this off again.
- Passwords in `CREATE USER` and similar statements are hidden before a query is sent. Other values that you typed in the query are not.
- A query in an answer is only text until you put it in the editor and run it, and the usual questions for production come then too.
- The API key is encrypted with a key in the system keychain, and forgotten when you change the service or its address.

## MCP for AI tools

MCP is off until you turn it on. Open its page with the plug button at the top of the sidebar, choose what each connection allows, and add Storelight to Claude Desktop, Cursor or VS Code with one click. The page also shows what AI tools ran. For Claude Code, run this once:

```sh
claude mcp add --transport stdio --scope user storelight -- "/Applications/Storelight.app/Contents/MacOS/Storelight" --mcp
```

This one works on every system, and installs Storelight first if it is not there yet:

```sh
claude mcp add --transport stdio --scope user storelight -- npx -y @cmsdev/storelight@latest --mcp
```

Storelight must be open while the tool uses it.

| Tool | What it does |
|---|---|
| `list_connections`, `list_schemas`, `list_tables`, `describe_table` | Look around |
| `get_schema` | Shows every table with its columns and links in one answer. Also offered as a resource |
| `summarize_column` | Counts what a column holds: empty, different, lowest, highest and the most common values |
| `check_database` | Finds missing keys, unused indexes and columns that run out of numbers |
| `saved_queries` | Reads the queries you saved for shared connections |
| `create_dashboard` | Makes a dashboard in the app from queries that read, and opens it |
| `create_notebook` | Makes a notebook in the app from Markdown with queries, and opens it. Runs none of them |
| `run_query` | Runs one read, with a 30 second limit |
| `explain_query` | Shows how the server would run a query, without running it |
| `find_value` | Looks for a value in every table, for up to 50 seconds |
| `execute_statement` | Runs one change, after you approve the exact SQL in the app |
| `execute_together` | Runs 2 to 10 changes to rows in one transaction, after you approve them all at once. If one fails, none is saved |
| `open_query_in_app` | Puts SQL in a tab for you to check and run |

There are four ready-made prompts, `explore`, `check-up`, `faster-query` and `dashboard`. In Claude Code they are commands such as `/mcp__storelight__explore`.

- **Keep parts private** on the MCP page hides columns, such as `email` or `salary`, and whole tables from AI tools, and from the queries that Ask AI runs by itself. It goes by name: a statement that mentions a private name is refused, and so is one that asks for all columns of several tables. `SELECT * FROM` one table works, and leaves the private columns out. A view that shows the column under another name is not covered until you add that name. For the strongest protection, connect with a database account that cannot read them. Redis has no such names. The same window can also cover personal data, such as names and email addresses, in every row that AI tools read, as **Hide personal data** does on your screen.
- **Set limits** on the MCP page caps the rows in one answer and the time of one query, and turns off tools that you do not want, such as looking for a value in every table.
- When you approve a small change, you can also let the next small ones from the same AI tool through for 15 minutes. It never applies to production, to statements of more than 100 rows, or to anything that changes the structure or runs without a WHERE. The MCP page shows until when, with a button to stop it.
- **Undo** beside a change on the MCP page puts back the rows that an AI tool changed or deleted, and takes out the ones it added, up to 1,000 for each statement, until you close the app. Changes that were made together are put back together. Rows that an INSERT takes from a query, and MongoDB, Cassandra, DynamoDB, Elasticsearch, Redis, ClickHouse, BigQuery, Snowflake, Trino, InfluxDB, CouchDB and Neo4j are not covered.
- Before you approve a change, you see how many rows it reaches and the first of them, when that can be told from the statement. For an `UPDATE` in an SQL database you see the old and the new value of each cell. They are worked out by a query, so nothing is changed yet. A trigger can still make something else of them.
- A connection is hidden from AI tools until you share it, and passwords are never sent to them.
- When a query names a table or column that does not exist, the AI tool is told which name was most likely meant. Names that you keep private are never suggested.
- Reads run in a transaction that is always rolled back, and that is read-only except on SQL Server, which has no such thing. Functions known to reach files or other sessions are refused. That list cannot be complete, so share a database account with few rights when the data matters.
- Rows that a tool reads go to the AI service behind it.
- Everything a tool runs, or was refused, appears in History under its name.
- **Report** on the MCP page lists what AI tools did today, in the last 7 or 30 days, or in everything that is kept: what was approved, declined, undone or failed, and which statements they ran. Save it as Excel or Markdown, or copy it, to show it to your team. Values in the statements, the reasons that the tools gave and error messages are left out unless you include them. Names of tables and columns stay. Storelight keeps the last 2,000 statements, and up to 2,000 older changes that you were asked about.
- The app listens on a socket file that only your user account can open. It opens no network port. Any program running as you can use it while MCP is on.

## In a terminal

Run a query without opening the app, for example in a script. It uses the connections you have in Storelight, and the passwords that the app saved in your keychain.

```sh
npx storelight query Shop "SELECT * FROM orders WHERE status = :s" --set s=paid
npx storelight query sales.csv "SELECT city, sum(total) FROM sales GROUP BY city"
npx storelight query Shop --saved "Monthly sales" --output sales.xlsx
```

With `npm install -g storelight`, leave out `npx`.

| Command | What it does |
|---|---|
| `connections` | Lists your connections |
| `queries` | Lists the queries you saved |
| `tables <connection>` | Lists the tables and views |
| `query <connection> "<query>"` | Runs a query. Without one, it is read from the input, from `--file` or from `--saved` |
| `help` | Shows every option |

- **Files:** in place of a connection, name a SQLite, DuckDB, CSV, Excel or JSON file.
- **Formats:** a terminal shows a table, and a pipe or a file gets CSV. Choose another with `--format`, or with the ending of `--output`: TSV, JSON, JSON Lines, YAML, SQL, Markdown, HTML, XML or Excel. One query that reads is written row by row, so its size is not limited.
- **Changes:** a query that may change something needs `--write`, and on a production connection `--production` too. A read-only connection never allows it.
- **Passwords:** when one is not saved, or there is no keychain as on a server, set `STORELIGHT_PASSWORD`.
- **When something fails,** the message goes to the error output and the command ends with 1.

## Shortcuts

Press ⌘/ and click the keys of a command to give it others. Keys that another command has move over to the new one. Dashboards, notebooks and other lists have none until you choose some. Keys for copying, finding and the like stay as they are.

| | |
|---|---|
| ⌘↩ / ⇧⌘↩ | Run the statement at the cursor or the selection / run all |
| ⌘. | Stop |
| ⌘T, ⌘W, ⌘S, ⌘O | New query, close, save, open a SQL file |
| ⇧⌘O | Query data files |
| ⇧⌘T | Reopen the tab that was closed last |
| ⌃Tab, ⌘1 to ⌘9 | Next tab, a tab by its place |
| ⌘-click a table in a query | Open it |
| ⌘B | Show or hide the sidebar |
| ⌘/ | List every shortcut, and choose other keys |
| ⌘F | Find in the rows shown |
| ⌘Z / ⇧⌘Z | Undo or redo an edit to a row. In a table without new edits, undo the last save |
| ⌘K | Search tables, connections and actions |
| ⌘Y | History |
| ⌘R | Refresh |
| ⇧⌘F | Format SQL |
| ⌘E | Explain the statement at the cursor |
| ⌘I | Ask AI |
| ⇧⌘I | Write the query that a comment asks for |
| ⇧⌘S / ⇧⌘D | Save the query / open saved queries |
| ⌘D | Select the word at the cursor, then the next place where it stands |
| ⌥⌘↑ / ⌥⌘↓ | Add a cursor above or below |

On Windows and Linux, use Ctrl instead of ⌘.

**Vim:** turn on *Use the keys of Vim in the editor* in Settings. The line below the editor shows the mode. Besides the usual commands of Vim, `:w` saves the query to its file, `:run` runs it, `:format` formats it and `:q` closes the tab. `"+y` and `"+p` use the clipboard of the computer. The shortcuts above keep working in every mode, and they win where both use a key.

## Where your data is

Settings, connections, history and logs are in `~/Library/Application Support/DB Client`, on Windows in `%APPDATA%\DB Client`, and on Linux in `~/.config/DB Client`.

## Limits

- **SQL Server:** a Windows account needs its password typed, because Storelight cannot use the one you are signed in to Windows with by itself. The port of a named instance is asked from SQL Server Browser over UDP 1434, which does not work through an SSH tunnel or a proxy, so give the port there. Windows and Microsoft Entra sign-in were tested against a server of our own, and not yet against a real domain or an Azure database.
- **MySQL:** SSL certificates issued to an IP address cannot be checked, so use a host name with the strictest encryption setting. A structure change that fails part of the way cannot be undone, as on Oracle.
- **Oracle:** binary values of more than 2,000 bytes can be read but not written, and signing in with a wallet or with Kerberos is not supported.
- **DuckDB:** takes foreign keys only when a table is created, and cannot change the columns of a table that others refer to.
- **SQLite:** cannot change the type or default of a column that exists, so the designer does not offer it. Encrypted files cannot be opened.
- **MongoDB:** no diagram, comparison, copy between connections, test data, user management or backup yet. Commands are read by Storelight, so JavaScript such as variables and functions does not work. On a server without a replica set, several changes are saved one after the other, and the app says so before you save.
- **Redis:** has none of these either, and no search in every value. Storelight connects to one server at a time, so in a cluster you see the keys of that server only. Commands that listen, such as `SUBSCRIBE` and `MONITOR`, do not work in a query tab. Sorting or filtering by what keys hold looks at the first 10,000 of a group. Collections of more than 1,000 parts and streams can be looked at, but only be changed with a command.
- **ClickHouse:** no users, comparison, diagram, copy between connections, test data or backup here yet, and an import that fails part of the way keeps the rows before it.
- **Tables:** the designer cannot change the primary key of an existing table.
- **Backups:** leave out user accounts, their rights and server settings, and restoring one never replaces tables that exist.
- **Updates:** there is no automatic update.
