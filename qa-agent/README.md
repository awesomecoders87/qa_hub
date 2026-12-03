# Self-Learning Playwright QA Agent

You give it **functionality specs** and **code**. It writes Playwright tests, runs them, works out why each failure happened, and **proposes** fixes. It can also have **several AI agents compete** on each fix and rank their answers. Nothing reaches your code or production until **a human approves it**, and everything happens under a written **policy** that limits what the AI may touch.

```
 specs (qa/features/*.md) + code
          │
   ┌──────▼──────┐   ┌───────────┐   ┌──────────────────────────────────────────┐
   │  Planner    │──▶│  Runner   │──▶│ Triage: environment? flaky (reruns)?      │
   │ writes tests│   │ Playwright│   │ app bug or test bug (spec decides)?       │
   └─────────────┘   └───────────┘   └───────────────�┬──────────────────────────┘
                                                     ▼
                       ┌─────────── Arena (agent vs agent) ───────────┐
                       │ surgeon        root-cause        defensive   │  ← each proposes a patch
                       │    │               │                 │       │
                       │  Policy check → Sandbox: failing test + full suite → Blind judge
                       └──────────────────────┬───────────────────────┘
                                              ▼
                            Proposal (ranked, diffs, reasons)  ── nothing applied yet
                                              ▼
                       Human: qa approve / qa reject (reason)  ── learning signal
                                              ▼
              qa deploy: diff-hash check → branch → re-test → traceable commit → deployCommand
                                              ▼
                              Knowledge store updated · audit log appended
```

## Quick start

```bash
npm install
npm run demo            # full offline demo against a buggy shop app (~5 min, no API key)
```

On your own project:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
cd /path/to/your-app
npx --prefix /path/to/qa-agent qa init     # creates qa.config.yaml, qa/policy.yaml, qa/features/
# edit qa.config.yaml: baseURL, startCommand, sourceGlobs, deployCommand
qa ingest docs/checkout-spec.md            # add functionality specs
qa plan                                    # generate tests from specs + code
qa cycle --arena                           # run tests, then triage + agent-vs-agent fixes
qa proposals                               # review
qa show P-...                              # triage, every candidate, diffs, scores, reasons
qa approve P-... --by alice [--candidate B]
qa deploy  P-... --by alice
```

Tip: `npm link` inside this folder makes the `qa` command available globally. If Playwright's own browser cannot be downloaded, set `browserChannel: chrome` to use installed Chrome.

## Commands

| Command | What it does |
|---|---|
| `qa init` | Create config, policy, and folders in the target project |
| `qa ingest <spec.md>` | Add a functionality spec, which is treated as the source of truth |
| `qa plan [--feature x]` | Generate Playwright tests from specs. Every generated test is policy-checked |
| `qa run` | Run the suite and record results (feeds flaky detection) |
| `qa fix [--arena] [--test str]` | Triage failures and create proposals. **Never edits your code** |
| `qa cycle [--arena]` | `run` + `fix` |
| `qa proposals` / `qa show <id>` | Review proposals (a Markdown copy is also in `.qa-agent/proposals/`) |
| `qa approve <id> --by <name>` | Approve (optionally pick `--candidate`). The diff hash is pinned |
| `qa reject <id> --by <name> --reason ".."` | Reject. The reason becomes a learned guardrail |
| `qa deploy <id> --by <name>` | Deploy an approved patch only |
| `qa skills` | What the agent has learned, strategy track record, flaky tests |
| `qa report` | HTML dashboard with side-by-side arena comparison (`.qa-agent/report.html`) |
| `qa audit [--verify]` | Hash-chained audit trail, with tamper check |
| `qa models [set\|fallback\|test]` | View and switch models per role; per-model track record |
| `qa alerts test` | Send a test alert to Slack/Teams |
| `qa hub test` / `qa hub push` | Check the connection to the QA Hub dashboard / send all existing runs and proposals to it (see `../qa-hub/README.md`) |
| `qa hub sync [--deploy] [--watch]` | Apply approve / reject decisions made in the QA Hub (deploy requests only with `--deploy`), with all policy checks |
| `--model provider:model` | Any command: use this model for every role, this run only |

## 1. Testing and triage

- **Planner** writes tests **from the spec, not from current behaviour**, so a buggy app can't "teach" the tests to accept its bugs. It follows Playwright best practice: role/label locators, web-first assertions, no hard waits, one behaviour per test, spec rule IDs in titles.
- **Triage** runs objective checks first:
  - **environment**: connection refused, browser launch failure, port in use, and similar. No code patch is proposed.
  - **flaky**: the test is re-run unchanged; if it ever passes, it's flaky. No code patch is proposed.
  - Otherwise the LLM decides **app_bug** or **test_bug**, quoting the spec rule that settles it. App fixes may only touch app paths; test fixes may only touch test paths.

## 2. Fixing: single agent or agent vs agent

`qa fix` runs one fixer. Which strategy it uses is **learned**: the one with the best approval record so far.
`qa fix --arena` runs every agent in `qa.config.yaml → arena.agents` in parallel. Each agent can use a different strategy and/or model:

| Strategy | Behaviour |
|---|---|
| `surgeon` | Smallest possible change; no refactoring |
| `root-cause` | Fixes the cause where it starts, not just the line that failed |
| `defensive` | Fixes the bug and guards closely related edge cases the spec names |

Every candidate goes through the same gates, in this order:

1. **Applies cleanly**: edits are exact search/replace operations that must match exactly once, so there are no ambiguous patches.
2. **Policy check**: scope, forbidden paths, size limits, banned code patterns, no test weakening.
3. **Sandbox verification**: in a throw-away copy of the project, the failing test must pass and **no test that passed before may fail**.
4. **Blind judge**: a separate model reviews the surviving candidates. Agent names are hidden and the order is shuffled to reduce bias. It scores correctness, minimality, maintainability and risk.

**Score = objective (max 70: pass all gates = 50, plus up to 10 for fewer lines and up to 10 for fewer files) + judge (max 30).** A candidate that fails any gate is disqualified, and the policy forbids approving it.

## 3. Human approval and deploy

- `approve` records who approved what and pins the **SHA-256 of the exact diff**. Approvers named `qa-agent`, `ai` or `bot` are refused (separation of duties). `min_approvals: 2` gives four-eyes review. Approvals expire after `expire_hours`.
- `deploy` refuses unless the proposal is approved. It then re-derives the patch, and if the code changed since approval (so the diff hash differs), it refuses. It creates the branch `qa-agent/fix-<id>`, applies the patch, and runs the full suite against `suite_gate`:
  - `no_regressions` (default): the target test passes and nothing that passed before now fails.
  - `all_green`: every test passes.
- It then commits with a traceable message (root cause, proposal ID, diff hash, `Approved-by`, `Deployed-by`) and runs `deployCommand` with `QA_BRANCH`, `QA_COMMIT` and `QA_PROPOSAL` set. If anything fails, only the files it touched are rolled back.
- It never pushes to main unless `allow_direct_to_main: true`. By default you get a branch ready for a PR.

## 4. Self-learning (what it actually means)

The model's weights never change. Learning is an explicit, reviewable memory in `.qa-agent/knowledge.json`:

| Signal | What the agent learns |
|---|---|
| Human **approves** a fix | The fixer's general lesson becomes a *candidate skill*. After `promote_after_evidence` approvals it becomes *active* and is injected into future prompts |
| Human **rejects** a fix | The reviewer's reason becomes an active guardrail immediately. Skills that were in the prompt lose confidence and are retired below `retire_below_confidence` |
| Arena results and approvals | Each strategy builds a track record. Single-agent mode picks the strategy with the best record |
| Same failure seen again | Recognised by a normalised error signature. The earlier approved fix is shown to the agents as precedent |
| Repeated runs | Per-test history keyed by a hash of the code. A test is only flagged flaky if it both passed and failed on **identical** code |

Use `QA_DEBUG_PROMPTS=<dir>` to save every prompt and response, so you can see exactly which policy rules, skills and precedents each agent was given. To share learning across projects, set `QA_KNOWLEDGE=/shared/knowledge.json`.

## 5. Model switching

Models are written as `provider:model`. `anthropic`, `openai` and `ollama` (local, free) are built in. You can add any OpenAI-compatible API (Groq, OpenRouter, Together, vLLM, LM Studio, a company LLM gateway) under `providers:`.

```yaml
models:
  default: anthropic:claude-sonnet-5-5   # any role not set below
  planner: anthropic:claude-opus-5-5     # writes tests
  triage:  anthropic:claude-haiku-5-5    # classifies failures (cheap + fast is fine)
  fixer:   anthropic:claude-sonnet-5-5   # proposes patches
  judge:   anthropic:claude-opus-5-5     # reviews arena candidates
  fallback: [anthropic:claude-haiku-5-5, ollama:llama3.1]   # tried in order if a call fails
providers:
  groq: { type: openai-compatible, baseURL: https://api.groq.com/openai/v1, apiKeyEnv: GROQ_API_KEY }
arena:
  agents:   # model-vs-model: each competitor can run on a different model
    - { name: claude,  strategy: surgeon,    model: anthropic:claude-sonnet-5-5 }
    - { name: gpt,     strategy: surgeon,    model: openai:YOUR_MODEL }
    - { name: local,   strategy: root-cause, model: ollama:llama3.1 }
```

| How to switch | Scope |
|---|---|
| `qa models set fixer openai:YOUR_MODEL` | Saved to `qa.config.yaml`. Roles: `default` `planner` `triage` `fixer` `judge` `all` |
| `qa models fallback anthropic:claude-haiku-5-5 ollama:llama3.1` | Saved fallback chain |
| `qa fix --arena --model ollama:llama3.1` | This command only, for every role |
| `QA_MODEL=… QA_JUDGE_MODEL=…` env vars | This terminal session |
| `qa models` | Shows the model for each role, arena competitors, providers, whether each key is set, and each **model's track record** (entries, arena wins, approvals, rejections) |
| `qa models test openai:YOUR_MODEL` | Checks that the model answers |

API keys always come from environment variables (`apiKeyEnv`), never from the config file. Model changes are written to the audit log. Tip: use a *different* model as judge than the fixers, so the judge doesn't favour answers written by its own model.

## 6. Slack and Microsoft Teams alerts

1. **Slack:** create an app at api.slack.com/apps → *Incoming Webhooks* → *Add New Webhook to Workspace* → pick a channel → copy the URL.
   **Teams:** in the channel, choose **⋯ → Workflows → "Post to a channel when a webhook request is received"** → copy the URL. Messages are sent as Adaptive Cards, which is what Teams Workflows requires.
2. Put the URLs in environment variables, not in the config file, because they are secrets:
   ```bash
   export SLACK_WEBHOOK_URL=https://hooks.slack.com/services/...
   export TEAMS_WEBHOOK_URL=https://...logic.azure.com/...
   ```
3. Configure the alerts in `qa.config.yaml` (this is the default):
   ```yaml
   alerts:
     slack: { webhookEnv: SLACK_WEBHOOK_URL }
     teams: { webhookEnv: TEAMS_WEBHOOK_URL }
     events: [run.failed, run.recovered, proposal.created, proposal.needs_human, deploy.succeeded, deploy.failed]
     # also available: proposal.approved, proposal.rejected
     onlyOnChange: true          # don't repeat run.failed while the same tests keep failing
     reportUrl: https://ci.example.com/artifacts/report.html   # optional "Open QA report" button
     mention: "<!here>"          # optional
   ```
4. Check it works: `qa alerts test`.

| Event | Message |
|---|---|
| `run.failed` / `run.recovered` | Failing tests listed, then an "all passing again" message when they recover |
| `proposal.created` | Triage, recommended fix and model, arena ranking, `qa approve …` command |
| `proposal.needs_human` | Flaky, environment, or no safe fix found |
| `proposal.approved` / `rejected` | Who decided, and the reason (which is learned) |
| `deploy.succeeded` / `failed` | Branch, commit, approvers, or why it failed |

Alerts never contain code diffs or raw stack traces. A failed alert is logged and audited but never stops the pipeline. Approving still happens in the CLI on purpose, so that every approval is recorded in the signed audit trail under a named person.

## 7. Policy (`qa/policy.yaml`)

Based on SOC 2 / ISO 27001 change management, least privilege, small reviewable changes, OWASP secure coding, and test integrity. Key rules:

- **Scope:** app fixes only in `editable_paths`; test fixes only in `test_paths`. Forbidden everywhere: secrets, `.env`, lockfiles, `package.json`, CI, Docker, infra, migrations, the specs, and the agent's own config and policy (the agent cannot rewrite its rules).
- **Size:** at most 3 files and 40 changed lines per patch; no new files; no new dependencies.
- **Test integrity:** no `skip`/`only`/`fixme`/`fail`, no deleted tests, no fewer assertions. Hard waits raise a warning.
- **Secure coding:** added lines are scanned for `eval`, `new Function`, disabled TLS, AWS keys, private keys, hard-coded credentials, `innerHTML` sinks and `debugger`.
- **Conduct rules** are injected into every agent prompt: fix only the failing behaviour, the spec is the source of truth, no "improvements", and never claim something is verified or deployed.
- **Approval and deploy:** human approval required, no AI approvers, approvals expire, no approving disqualified candidates, branch-only deploys.

The policy is checked in code, not just requested in the prompt. If an agent ignores the prompt, its patch is still blocked.

## Offline demo

`npm run demo` copies `demo/shop` (a small cart app with 3 planted defects) to `/tmp/qa-demo-shop` and runs the whole lifecycle. It uses `QA_LLM=scripted`: the agents' *answers* are canned in `demo/shop/qa/mock-llm.mjs`, and in each round one competitor deliberately misbehaves so you can watch the guardrails work. Everything else is real: Chrome running the tests, sandboxes, policy checks, scoring, approvals, git branches and commits, the deploy command, learning, and the audit chain. Expected result: 5/8 → 8/8 passing, with the bad candidates blocked.

## Project layout

```
src/
  cli.ts            commands
  agents/planner.ts tests from specs
  agents/triage.ts  env / flaky / app_bug / test_bug
  agents/fixer.ts   strategies + fix prompt
  agents/judge.ts   blind comparative review
  arena.ts          candidates → policy → sandbox → judge → proposal
  policy.ts         policy loader + patch/test checks
  knowledge.ts      self-learning memory
  proposals.ts      proposal store, approve/reject, deploy gate
  deploy.ts         branch → re-test → commit → deployCommand
  audit.ts          hash-chained audit log
  runner.ts         Playwright execution + result parsing
  workspace.ts      edit planning, diffs, sandboxes
  report.ts         HTML dashboard
  alerts.ts         Slack + Teams webhooks
  llm.ts            model router: providers, per-role models, fallback
policies/default-policy.yaml
demo/               buggy shop app + scripted demo
```

## Limits to know

- Sandbox verification starts your app with `startCommand` on the configured port. Candidates are verified one after another, so a 3-agent arena costs about 6 suite runs per failure.
- Fixes are limited to what's under `sourceGlobs`, up to about 60k characters of context. Point the globs at the code for the feature under test.
- Backend-only failures (database state, external APIs) are classified, but fixing them may need `editable_paths` widened. Keep that a deliberate policy decision.
