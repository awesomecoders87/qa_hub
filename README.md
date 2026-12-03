# qa_hub

A self-learning QA agent and a dashboard for its results.

| Folder | What it is |
|---|---|
| [`qa-agent/`](qa-agent/README.md) | The AI testing agent: writes Playwright tests from feature specs, runs them, triages failures, proposes fixes (several competing AI fixers), and deploys a fix only after a person approves it. |
| [`qa-hub/`](qa-hub/README.md) | QA Hub: a web dashboard for many projects. Test runs, issues, AI fix proposals, approvals in the browser, teammates and roles. SQLite now, PostgreSQL ready. |

## Quick start (Windows PowerShell)

```powershell
cd qa-hub;   npm.cmd install; npm.cmd start      # dashboard on http://localhost:4500
cd ../qa-agent; npm.cmd install
npm.cmd run qa -- init --project ..\my-project   # set up a project to test
```

See each folder's README for the details.
