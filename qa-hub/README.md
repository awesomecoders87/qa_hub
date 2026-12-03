# QA Hub

One dashboard for every project that uses the self-learning QA agent: test runs, issues, AI fix
proposals, teammates and roles.

```
 Project A (qa-agent)   Project B (qa-agent)   Relaya (qa-agent)
        └──────────── results after every run (project token) ───────────┐
                                                                         ▼
                 QA Hub (this folder): website + API + database (SQLite now, PostgreSQL later)
```

## Start it

```powershell
cd qa-hub
npm.cmd install
npm.cmd start
```

Open http://localhost:4500. The first visit asks you to create the **owner** account.

## Connect a project

1. In the hub: **+ Add project** (owner only). The project token is shown **once**: copy it.
2. On the machine that runs the agent, save the token:
   ```powershell
   [Environment]::SetEnvironmentVariable("QA_HUB_TOKEN", "qa_proj_...", "User")
   ```
   (Several projects on one machine? Use a different variable per project and set `tokenEnv` to it.)
3. In the project's `qa.config.yaml`:
   ```yaml
   hub:
     url: http://localhost:4500
     tokenEnv: QA_HUB_TOKEN
   ```
4. Check the connection and send what the project already has:
   ```powershell
   npm.cmd run qa -- hub test --project ..\relaya-qa
   npm.cmd run qa -- hub push --project ..\relaya-qa
   ```
After that, every `qa run`, `qa fix`, `qa approve`, `qa reject` and `qa deploy` updates the hub
automatically. If the hub is down, the agent prints a warning and carries on.

## What you see

| Page | Shows |
|---|---|
| **Projects** | A card per project: last-run pass rate, open issues, trend line |
| **Dashboard** | Pass rate over time, passed/failed/skipped per run, open issues, most failing tests, recent runs |
| **Run** | Outcome donut, slowest tests, every test with its error (filter by failed / passed / skipped) |
| **Issues** | One issue per failing test: opened on first failure, resolved when it passes, reopened if it fails again. AI triage (app bug / test bug), history strip, assignee |
| **AI fixes** | Every proposal: triage, each competing fix with its score, reasons and code change, approvals; approve / reject / deploy |
| **Activity** | Who did what and when (runs received, invites, role changes, token changes) |
| **Settings & team** | Invite teammates, change roles, remove members, replace the project token |

## Approving AI fixes in the browser

1. Open **AI fixes** → a proposal. Approvers see **Your decision**: pick a candidate and **Approve**
   (tick *Also deploy once approved* if you like), or **Reject** with a reason (the agent learns from it).
   An approved fix gets a **Request deploy** button.
2. The hub only records the decision ("waiting for the agent"). You can **Withdraw** it until the agent picks it up.
3. On the project's machine, the agent applies it:
   ```powershell
   npm.cmd run qa -- hub sync --project ..\relaya-qa             # approvals and rejections
   npm.cmd run qa -- hub sync --deploy --project ..\relaya-qa    # also carry out deploy requests
   npm.cmd run qa -- hub sync --watch --project ..\relaya-qa     # keep checking every 60 s (Ctrl+C stops)
   ```
   The agent re-checks everything with its own policy (`qa/policy.yaml`): approval count, expiry,
   disqualified candidates, and that the code change is byte-for-byte the one you saw (diff hash).
   Deploys need `--deploy` because they create git branches on that machine.
4. The result (applied / failed and why) appears on the proposal page, in **Activity**, and in the
   project's own audit log under your email.

The hub shows only the choices the agent will accept: it learns the approval rules (`min_approvals`,
`expire_hours`, `allow_approving_disqualified`) from the agent each time proposals are sent.

## Roles

| Role | Can |
|---|---|
| **Owner** (workspace) | Everything, on every project. Add projects, invite other owners |
| **Admin** | Manage members, invites and the token of their projects |
| **Approver** | Approve, reject and request deploys of AI fixes |
| **Developer** | Assign issues |
| **Viewer** | Read-only |

**Getting people in.** Either they register at `/register` (link on the login page) and a project
admin then adds their email under **Settings & team → Add teammate** (an existing account is added
at once), or the admin adds an email that has no account yet and gets an invite link to send.
Invite links work once and expire after 7 days. A registered account sees no project until it is
added to one, and only owners can create projects.

The `REGISTRATION` setting (in `.env`) controls `/register`: `open` (default), `off`, or a list of
allowed email domains such as `stelleninfotech.com`. Limit it to your domain before making the hub
reachable from a network. One computer can create at most 10 accounts per hour.

## Forgot your password?

There is no reset email yet. On the computer that runs the hub, in the `qa-hub` folder:

```powershell
npx.cmd tsx scripts/reset-password.ts --list            # see the account emails
npx.cmd tsx scripts/reset-password.ts you@example.com   # type the new password twice (hidden)
```

To make someone a workspace owner from the terminal (promotes an existing account, or prints an
owner invite link if they have none): `npx.cmd tsx scripts/make-owner.ts someone@example.com`.

The password reset signs that user out everywhere. If five wrong tries locked the login, restart the hub (or wait 15 minutes).

## Switching to PostgreSQL

The app is written for both databases; only `DATABASE_URL` changes.

1. Install Docker Desktop. Copy `.env.example` to `.env` and add `POSTGRES_PASSWORD=<long random string>`.
2. Start PostgreSQL: `docker compose up -d postgres`
3. Copy everything across (users, passwords, projects, tokens, history):
   ```powershell
   npx tsx scripts/copy-to-postgres.ts sqlite:./data/qa-hub.db postgres://qahub:<password>@localhost:5432/qahub
   ```
4. Set `DATABASE_URL=postgres://qahub:<password>@localhost:5432/qahub` in `.env` and restart,
   or run everything in Docker: `docker compose up -d`.

Agents keep working without changes: their tokens are copied too.

## Testing

`scripts/smoke-test.mjs` checks a **fresh** hub end to end (setup, login, projects, ingest, every
page, invites, roles, security). Run it against a throw-away database, never your real one:

```powershell
$env:DATABASE_URL="sqlite:./data/smoke.db"; $env:PORT="4501"; npm.cmd start     # terminal 1
node scripts/smoke-test.mjs http://localhost:4501                                  # terminal 2
```

## Security notes

- Passwords are hashed (scrypt). Session ids, invite links and project tokens are stored only as SHA-256 hashes.
- Session cookies are HttpOnly and SameSite=Lax; form posts from other sites are refused.
- Five wrong passwords lock that email for 15 minutes.
- By default the hub listens on `127.0.0.1` (this computer only). Before exposing it to a network, put it
  behind HTTPS (e.g. a reverse proxy) and set `HOST=0.0.0.0`.

## Next steps

1. Alert rules per project: Slack, Teams and email (including sending invites by email)
2. Grafana dashboards on the same database
