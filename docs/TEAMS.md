# Storelight for teams

One server with the databases of your team, which everyone opens in a browser. Nobody needs a database password, and you say who may read, who may change, and whose changes need a yes from someone else.

![A change that waits for a second person, with the row before and after](images/team-request.png)

## Start it

```
docker run -d --name storelight -p 127.0.0.1:8420:8420 -v storelight:/data --restart unless-stopped ghcr.io/chandra-mauli-sharma/storelight
docker logs storelight
```

The log shows a link. Open it to choose the password of the first administrator, then sign in as `admin@localhost`. It works once, within 7 days. There is a [compose.yml](../compose.yml) too.

A database on the same computer is not at `127.0.0.1` for a container. Use `host.docker.internal`, and on Linux also add `--add-host host.docker.internal:host-gateway` to the command.

Without Docker, it runs on Node.js 22 or newer: `npm ci && npm run build:server && node out/server/start.mjs`.

## Share a database

1. Choose *Add a connection*, and fill in the server as in the app. The password is encrypted on the server and never sent to a browser.
2. Choose *Team*, *People*, *Invite someone*. You get a link to send. Nothing is emailed.
3. In *Connections*, choose *Who may use it*:

| | Reads | Runs a change |
| --- | --- | --- |
| Read | yes | no |
| Read, and ask for changes | yes | after someone else says yes |
| Read and change | yes | at once |

*Says yes to others* lets a person answer changes. Nobody can answer their own. *Hide some* keeps tables and columns from a person, also in queries, exports and the record.

Give Storelight a database user that can do no more than the team needs. The rules here come on top of the rights of that user, and not in place of them.

## Changes that need a second person

Someone runs an `UPDATE`, `INSERT`, `DELETE` or `MERGE` as always, and Storelight asks why. The change then runs once and is taken back, so that the person who answers sees every row before and after, also in tables that foreign keys and triggers reach. A yes saves exactly that. If the data has changed in the meantime, nothing is saved and the new outcome is shown.

A change of a table itself, such as `ALTER TABLE`, cannot be tried first. It runs when someone says yes.

## Forms for people who don't write SQL

An administrator writes a query once, with a name such as `:city` where a value goes, and others fill in a form. They need no right to the database: the form lets them run exactly that query and nothing else.

![A form that moves a customer to another city, with the row before and after](images/team-form.png)

*Team*, *Forms*, *New form* starts one, also from a saved query. For each value, say what people see and what it is: text, a number, a date, yes or no, or one of a list. What they type always stays a value and never becomes part of the query.

- **Forms that read** show a table, up to 5,000 rows, which can be saved as CSV.
- **Forms that change something** show every row before and after, and save it only then. Tick *someone else says yes first* to have a second person look at it. Someone without a right to the table sees the first column and what changes, and not the rest of the row.
- **A link** opens a form directly, for whoever may use it.

## AI tools

Claude, Cursor and other tools that speak MCP can work with the databases of the team, each in the name of one person. They can never do more than that person, and hidden tables and columns stay hidden from them too.

1. An administrator ticks *People may let their AI tools use it* for a connection, under *Who may use it*. It is off at first.
2. Each person chooses *Team*, *You*, *Connect an AI tool*, and gets a key and the command to copy, such as:

```
claude mcp add --transport http storelight-team https://db.example.com/mcp --header "Authorization: Bearer sl_…"
```

A tool reads, or also asks for changes. A person says yes to each change after seeing every row before and after: the person whose tool it is, if they may make changes alone, and otherwise someone else. A tool can fill in forms as well, and makes dashboards and notebooks for the team.

The record says which tool did what. The rows that a tool reads go to the service behind it, such as Anthropic or OpenAI. A key is shown once, and stops working when it is removed or when the person may no longer sign in.

## For programs

A form that reads is also an address, so a script, a spreadsheet or another service can get its rows without a password to the database and without SQL of its own. Open the form and look under *Use it from a program*:

```
curl -H "Authorization: Bearer sl_…" "https://db.example.com/v1/forms/<id of the form>?city=Pune"
```

The answer is JSON with `columns` and `rows`. Add `format=csv` for a CSV file, or send the values as a JSON object with `POST`. `GET /v1/forms` lists the forms a key may use, with their values.

The key is one that a person makes under *You*, *Connect an AI tool*, for a connection where an administrator allows AI tools. The program can never see more than that person, hidden columns stay hidden, a value is always a value and never SQL, and the record shows each call. A form that changes data is not answered here, because a change needs a person who sees it first. An answer holds up to 5,000 rows, and `more` says when there were more.

## On a phone

Open the address of the server in the browser of a phone and sign in. Everything is there: answer a change after seeing every row, fill in a form, look at tables, dashboards and the record. *Add to home screen* in the browser gives it an icon and a window of its own. A phone outside your network needs the server behind https or a VPN, see below.

<img src="images/team-phone.png" width="320" alt="A change on a phone, with the reason, the row before and after, and the buttons Decline and Yes, save it">

## The record

*Team*, *Record* lists who ran what, when, why and who said yes. A change of up to 1,000 rows can be undone from there. Administrators see everything, and others see what they did and what they may answer.

## Who can reach what

Administrators have four more pages under *Team*, *Admin*. Nobody else sees them, and the server refuses what they do to everyone else.

![Everything that one person can reach](images/team-person.png)

- **People:** choose a name to see everything that this person can reach: connections, forms, keys of AI tools, and the browsers where they are signed in. Change or end each of it there. *Nothing at all* keeps one person out of a connection that everyone else may use.
- **Take everything away** signs a person out and ends their access to every connection, the forms given to them by name, and their keys. They stay in the team and can sign in again, and forms for everyone stay as they are. To keep someone out, choose *Turn off* or *Remove* under *People*.
- **Keys and sign-ins** lists every key and every browser of the team, with when it was last used. A key or sign-in that you end stops working at once, also one with a company account. For a sign-in, the server keeps the kind of browser and the network address. A key itself is never shown again.
- **Changes to the team** says who invited whom, who changed what someone may do, with what it was before, and who ended a key or a sign-in. It is kept in `actions.jsonl` in the data folder and starts with the version that brought this page.

## Put it on the internet or a network

Passwords must not travel unprotected, so put something with https before it, such as Caddy, nginx or a tunnel, and say which address people type:

```
docker run -d -e STORELIGHT_URL=https://db.example.com …
```

With Caddy, this is the whole configuration:

```
db.example.com {
  reverse_proxy 127.0.0.1:8420
}
```

## Sign in with Google, Microsoft or Okta

People can use the account of their company, so nobody keeps one more password. This works with every service that speaks OpenID Connect, such as Google Workspace, Microsoft Entra, Okta, Auth0, Keycloak and Authentik.

1. Make an app for the web at the service. The address that it sends people back to is `https://db.example.com/auth/callback`, with your own address. The log shows it at the start.
2. Start the server with what the service gave you:

```
docker run -d -e STORELIGHT_URL=https://db.example.com \
  -e STORELIGHT_SIGN_IN=google \
  -e STORELIGHT_SIGN_IN_CLIENT=… -e STORELIGHT_SIGN_IN_SECRET=… …
```

| Service | `STORELIGHT_SIGN_IN` |
| --- | --- |
| Google | `google` |
| Microsoft Entra | `https://login.microsoftonline.com/<directory id>/v2.0` |
| Okta | `https://<your company>.okta.com` |
| Another one | The address of its issuer |

3. Invite people with the email address of that account, and tell them the address of the server. They need no link.

- `STORELIGHT_SIGN_IN_DOMAINS=example.com` lets everyone with an address there in without an invitation. They see nothing until you share something with them. At Google, only accounts that the company manages count.
- `STORELIGHT_SIGN_IN_ONLY=1` turns passwords off. `admin@localhost` keeps one, for the day when the service cannot be reached.
- Someone signs in again every day, so an account that the company closed is out by the next day. Their AI tools keep their keys until you end the keys or turn the person off under *People*.
- When it does not work, the reason is in `main.log` in the data folder.

## Settings

| Variable | What it does |
| --- | --- |
| `STORELIGHT_URL` | The address that people type. Needed behind a proxy |
| `STORELIGHT_KEY` | Encrypts the passwords. Without it, a key is made and kept in the data folder, next to what it protects |
| `STORELIGHT_SIGN_IN` | The company accounts to sign in with, see above |
| `STORELIGHT_SIGN_IN_CLIENT`, `STORELIGHT_SIGN_IN_SECRET` | What the service calls the client ID and the client secret |
| `STORELIGHT_SIGN_IN_NAME` | What the button says, when it is not Google, Microsoft or Okta |
| `STORELIGHT_SIGN_IN_DOMAINS` | Domains whose people join by themselves, with commas between them |
| `STORELIGHT_SIGN_IN_ONLY` | `1` turns passwords off |
| `STORELIGHT_RESET` | An email address. A new link for that person is shown in the log at the start, for an administrator who forgot the password. Remove it afterwards |
| `STORELIGHT_DATA` | The folder for everything it keeps. `/data` in the image |
| `STORELIGHT_HOST`, `STORELIGHT_PORT` | Where it listens |

## Good to know

- Do not go back to a version before 1.85 once someone has *Nothing at all* on a connection. Older versions do not know it, and let that person read.
- Back up the data folder. If you lose the key, the passwords have to be typed again.
- Statements in the record are plain text in the data folder, with passwords in them hidden. The rows that a change touched are encrypted.
- Saved queries, dashboards and notebooks belong to the team. A person only sees those of connections that they may use.
- SQLite and DuckDB files, Ask AI, schedules, imports and backups are only in the app for now.
- For someone with hidden columns, `SELECT *`, diagrams and check-ups are not offered, because they would give the columns away.
