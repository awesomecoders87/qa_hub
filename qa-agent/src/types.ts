export type StrategyId = 'surgeon' | 'root-cause' | 'defensive';

export interface ArenaAgentConfig {
  name: string;
  strategy: StrategyId;
  model?: string;
}

export interface QaConfig {
  root: string;
  name: string;
  baseURL: string;
  /** How to start the app locally. Unset when baseURL is an already-running site (staging/live). */
  startCommand?: string;
  featuresDir: string;
  testDir: string;
  sourceGlobs: string[];
  deployCommand?: string;
  browserChannel?: string;
  flakyReruns: number;
  testTimeoutMs: number;
  models: { default: string; judge: string; planner?: string; triage?: string; fixer?: string; fallback: string[] };
  providers: Record<string, ProviderConfig>;
  arena: { agents: ArenaAgentConfig[] };
  alerts: AlertsConfig;
  /** Optional QA Hub (multi-project dashboard) that receives runs and proposals. */
  hub?: { url: string; tokenEnv: string };
}

export interface ProviderConfig {
  type: 'anthropic' | 'openai-compatible';
  baseURL?: string;
  apiKeyEnv?: string;          // name of the env var holding the key — never the key itself
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export type AlertEvent =
  | 'run.failed' | 'run.recovered'
  | 'proposal.created' | 'proposal.needs_human'
  | 'proposal.approved' | 'proposal.rejected'
  | 'deploy.succeeded' | 'deploy.failed';

export interface AlertsConfig {
  slack?: { webhookEnv?: string; webhookUrl?: string };
  teams?: { webhookEnv?: string; webhookUrl?: string };
  events: AlertEvent[];
  onlyOnChange: boolean;       // run.failed only when the set of failing tests changes
  reportUrl?: string;          // e.g. CI artifact link to report.html, shown as a button
  mention?: string;            // e.g. "<!here>" (Slack) or "@QA-Team" text
}

export interface FileEdit {
  file: string;   // path relative to project root
  find: string;   // exact text that must occur exactly once
  replace: string;
}

export interface TestResult {
  id: string;
  title: string;
  file: string;   // relative to project root
  line: number;
  status: 'passed' | 'failed' | 'skipped' | 'timedOut' | 'interrupted';
  error?: string;
  durationMs: number;
}

export interface RunSummary {
  runId: string;
  startedAt: string;
  results: TestResult[];
  passed: number;
  failed: number;
  setupError?: string;
  exitCode: number;
}

export type FailureClass = 'app_bug' | 'test_bug' | 'flaky' | 'environment';

export interface FailureRecord {
  testId: string;
  title: string;
  file: string;
  line: number;
  error: string;
  signature: string;
}

export interface TriageResult {
  classification: FailureClass;
  confidence: number;
  explanation: string;
  specEvidence?: string;
  rerunPasses?: number;
  rerunTotal?: number;
}

export interface PolicyResult {
  passed: boolean;
  violations: string[];
  warnings: string[];
  stats: { files: number; added: number; removed: number };
}

export interface Verification {
  applied: boolean;
  applyError?: string;
  targetPassed: boolean;
  suitePassed: number;
  suiteFailed: number;
  regressions: string[];
  log: string;
}

export interface Lesson {
  title: string;
  category: 'fixing' | 'testing' | 'triage' | 'guardrail';
  text: string;
  reinforces?: string; // id of an existing skill this confirms
}

export interface Candidate {
  label: string;            // anonymised label used by the judge: A, B, C…
  agent: string;
  strategy: StrategyId;
  model: string;
  summary: string;
  rootCause: string;
  confidence: number;
  edits: FileEdit[];
  diff: string;
  diffHash: string;
  lesson?: Lesson;
  usedSkills: string[];
  policy: PolicyResult;
  verification?: Verification;
  objectiveScore: number;
  judgeScore: number;
  judgeNotes: string;
  score: number;
  disqualified: boolean;
  reasons: string[];
}

export type ProposalStatus =
  | 'pending'
  | 'needs_human'
  | 'approved'
  | 'rejected'
  | 'deployed'
  | 'deploy_failed';

export interface Approval { by: string; at: string; comment?: string }

export interface Proposal {
  id: string;
  createdAt: string;
  status: ProposalStatus;
  mode: 'single' | 'arena';
  failure: FailureRecord;
  triage: TriageResult;
  candidates: Candidate[];
  recommended: number | null;
  chosen?: number;
  approvals: Approval[];
  approvedDiffHash?: string;
  rejection?: { by: string; at: string; reason: string };
  deploy?: { at: string; by: string; branch?: string; commit?: string; output: string; ok: boolean };
}
