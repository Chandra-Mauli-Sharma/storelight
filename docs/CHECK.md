# A safety check for database changes

`storelight check` reads migration files before anyone runs them, and says which statements lose data, stop an app that is running, or hold a table up. It runs in a terminal and in pull requests on GitHub. It reads the files only, so it needs no database, no password and not the app.

```sh
npx storelight check db/migrations
```

```
db/migrations/014_orders.sql:2  STOP  Drops the column orders.note. Its values are gone for good, and an app that still reads or writes it fails from that moment.
    Safer: Stop using it in the app first, and drop it in a later change.
    To allow it: -- storelight: allow drop-column
```

## In pull requests on GitHub

Add this file to your repository as `.github/workflows/database-changes.yml`:

```yaml
name: Database changes
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: Chandra-Mauli-Sharma/storelight@v1.84.0
```

It looks at the `.sql` files that a pull request adds or changes. Each finding is marked on its line, the pull request gets one comment that is kept up to date, and the check fails when a change can lose data or stop the app.

| Input | What it does |
| --- | --- |
| `files` | Files or folders to look at. Without it, the `.sql` files that the pull request changes |
| `engine` | `postgres`, `mysql`, `mssql`, `oracle` or `sqlite`. Without it, a guess from each file |
| `strict` | `true` fails on warnings too |
| `comment` | `false` leaves the pull request without a comment |
| `version` | The version of Storelight to use, `latest` by default |

## What it finds

These fail the check:

| Rule | What it is |
| --- | --- |
| `drop-table`, `drop-database` | A table, schema or database is dropped |
| `drop-column` | A column is dropped |
| `truncate` | A table is emptied |
| `no-where` | An `UPDATE` or `DELETE` has no `WHERE` |
| `required-column` | A column is added as `NOT NULL` without a default |

These are warnings:

| Rule | What it is |
| --- | --- |
| `rename` | A table or column gets another name, which an app that runs does not know yet |
| `change-type` | A column gets another type, which can cut values and writes the table again |
| `index-locks` | An index is built in a way that makes writes wait, in PostgreSQL and SQL Server |
| `key-checks` | A foreign key or check reads every row while the table is held, in PostgreSQL |
| `unique` | A unique key or index fails if the same value is there twice |
| `required-column` | `SET NOT NULL` fails if a row has no value |

A table that the same file makes is left alone, because it is empty.

## When a change is meant as it is

Put a comment on the line above the statement, with the name of the rule:

```sql
-- storelight: allow drop-column
-- Nothing has read it since March.
ALTER TABLE orders DROP COLUMN note;
```

`-- storelight: allow all` anywhere in a file lets the whole file pass. The comment stays in the file, so whoever reviews the pull request sees that someone decided it.

## Good to know

- It knows the statements and not your data. It cannot tell a table of ten rows from one of a hundred million, so it says what *can* happen.
- Statements that a program builds while it runs, such as migrations written in Python or Ruby, are not read. Only `.sql` files are.
- To see what a change really does to your rows, use *Rehearse* in the app: it runs the change, shows every row before and after, and takes it back.
- Other options: `--strict`, `--json`, `--report <file>` and `--engine <kind>`. It ends with 1 when something has to be looked at, and with 2 when a file could not be read.
