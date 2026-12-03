import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import type { QaConfig } from './types.ts';

export const AGENT_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const stateDir = (root: string) => path.join(root, '.qa-agent');

/** `startCommand: none` (or empty) means baseURL is an already-running site: test it as-is. */
function startCommandOf(raw: Record<string, unknown>): string | undefined {
  if (!('startCommand' in raw)) return 'npm start';
  const v = raw.startCommand == null ? '' : String(raw.startCommand).trim();
  return v === '' || v.toLowerCase() === 'none' ? undefined : v;
}

export function loadConfig(root: string): QaConfig {
  const file = path.join(root, 'qa.config.yaml');
  if (!fs.existsSync(file)) throw new Error(`No qa.config.yaml in ${root}. Run "qa init" first.`);
  const raw = YAML.parse(fs.readFileSync(file, 'utf8')) ?? {};
  return {
    root,
    name: raw.name ?? path.basename(root),
    baseURL: raw.baseURL ?? 'http://localhost:3000',
    startCommand: startCommandOf(raw),
    featuresDir: raw.featuresDir ?? 'qa/features',
    testDir: raw.testDir ?? 'qa/tests',
    sourceGlobs: raw.sourceGlobs ?? ['src/**/*.{js,ts}'],
    deployCommand: raw.deployCommand,
    browserChannel: process.env.QA_BROWSER_CHANNEL ?? raw.browserChannel,
    flakyReruns: raw.flakyReruns ?? 2,
    testTimeoutMs: raw.testTimeoutMs ?? 15000,
    models: {
      default: process.env.QA_MODEL ?? raw.models?.default ?? 'anthropic:claude-sonnet-5-5',
      judge: process.env.QA_JUDGE_MODEL ?? raw.models?.judge ?? 'anthropic:claude-opus-5-5',
      planner: raw.models?.planner,
      triage: raw.models?.triage,
      fixer: raw.models?.fixer,
      fallback: raw.models?.fallback ?? [],
    },
    providers: raw.providers ?? {},
    alerts: {
      slack: raw.alerts?.slack,
      teams: raw.alerts?.teams,
      events: raw.alerts?.events ?? ['run.failed', 'run.recovered', 'proposal.created', 'proposal.needs_human', 'deploy.succeeded', 'deploy.failed'],
      onlyOnChange: raw.alerts?.onlyOnChange ?? true,
      reportUrl: raw.alerts?.reportUrl,
      mention: raw.alerts?.mention,
    },
    hub: (process.env.QA_HUB_URL ?? raw.hub?.url)
      ? { url: String(process.env.QA_HUB_URL ?? raw.hub.url).replace(/\/+$/, ''), tokenEnv: raw.hub?.tokenEnv ?? 'QA_HUB_TOKEN' }
      : undefined,
    arena: {
      agents: raw.arena?.agents ?? [
        { name: 'surgeon', strategy: 'surgeon' },
        { name: 'root-cause', strategy: 'root-cause' },
        { name: 'defensive', strategy: 'defensive' },
      ],
    },
  };
}

export const CONFIG_TEMPLATE = `# QA agent configuration for this project
name: my-app
baseURL: http://localhost:3000
startCommand: npm start            # how to start the app for testing; "none" to test an already-running site at baseURL
featuresDir: qa/features           # put functionality specs here (Markdown)
testDir: qa/tests                  # generated + human tests live here
sourceGlobs:                       # code the agent may read for context
  - "src/**/*.{js,ts,jsx,tsx}"
# deployCommand: npm run deploy:staging   # runs only after human approval
# browserChannel: chrome                  # use installed Chrome instead of bundled Chromium
flakyReruns: 2

# ── Models ── "provider:model". Switch any time: qa models set <role> <model>, or --model on any command.
models:
  default: anthropic:claude-sonnet-5-5   # used by any role not set below
  judge: anthropic:claude-opus-5-5       # reviews arena candidates
  # planner: anthropic:claude-opus-5-5   # writes tests
  # triage:  anthropic:claude-haiku-5-5  # classifies failures
  # fixer:   anthropic:claude-sonnet-5-5 # proposes patches
  fallback:                              # tried in order if a call fails (outage, rate limit, no key)
    - anthropic:claude-haiku-5-5
# providers:                             # anthropic, openai and ollama are built in
#   groq:   { type: openai-compatible, baseURL: https://api.groq.com/openai/v1, apiKeyEnv: GROQ_API_KEY }
#   gateway: { type: openai-compatible, baseURL: https://llm.mycompany.com/v1, apiKeyEnv: LLM_GATEWAY_KEY }

# ── Alerts ── webhook URLs are secrets: keep them in environment variables
alerts:
  slack: { webhookEnv: SLACK_WEBHOOK_URL }
  teams: { webhookEnv: TEAMS_WEBHOOK_URL }
  events: [run.failed, run.recovered, proposal.created, proposal.needs_human, deploy.succeeded, deploy.failed]
  onlyOnChange: true                     # don't repeat run.failed if the same tests keep failing
  # reportUrl: https://ci.example.com/artifacts/report.html
  # mention: "<!here>"

# ── QA Hub ── optional multi-project dashboard; results are sent after every run
# hub:
#   url: http://localhost:4500
#   tokenEnv: QA_HUB_TOKEN               # env var holding the project token from the hub

arena:                             # agent-vs-agent competitors
  agents:
    - { name: surgeon,    strategy: surgeon }
    - { name: root-cause, strategy: root-cause }
    - { name: defensive,  strategy: defensive }
    # Mix models in the arena, e.g.:
    # - { name: gpt-surgeon, strategy: surgeon, model: openai:YOUR_MODEL }
    # - { name: local,       strategy: surgeon, model: ollama:llama3.1 }
`;
