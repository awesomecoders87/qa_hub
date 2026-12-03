/**
 * Talks to the QA Hub (multi-project dashboard), when qa.config.yaml has a `hub:` section.
 *  - sends runs and proposals (automatically after run / fix / approve / reject / deploy)
 *  - `qa hub sync` picks up approve / reject / deploy decisions people made in the browser and applies
 *    them through the same functions as the terminal commands, so every policy check still runs here.
 * The hub is optional: if it is down or misconfigured, the agent warns and carries on. A run never
 * fails because of the hub.
 */
import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './config.ts';
import { alertDecision, alertDeploy } from './alerts.ts';
import { deploy } from './deploy.ts';
import { loadPolicy, type Policy } from './policy.ts';
import { approve, listProposals, loadProposal, reject } from './proposals.ts';
import { parseReport } from './runner.ts';
import { failureSignature, log } from './util.ts';
import type { KnowledgeStore } from './knowledge.ts';
import type { Proposal, QaConfig, RunSummary } from './types.ts';

export const hubConfigured = (cfg: QaConfig) => !!cfg.hub;

async function call(cfg: QaConfig, method: 'GET' | 'POST', route: string, body?: unknown): Promise<any> {
  const hub = cfg.hub!;
  const token = process.env[hub.tokenEnv];
  if (!token) throw new Error(`${hub.tokenEnv} is not set. Copy the project token from the hub (project → Settings) into that environment variable.`);
  const res = await fetch(`${hub.url}/api/v1${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`hub answered ${res.status}: ${json.error ?? res.statusText}`);
  return json;
}

/** The approval rules from qa/policy.yaml, so the hub only offers decisions the agent will accept. */
function policyPayload(cfg: QaConfig) {
  try {
    const a = loadPolicy(cfg.root).approval;
    return { minApprovals: a.min_approvals, expireHours: a.expire_hours, allowApprovingDisqualified: a.allow_approving_disqualified };
  } catch { return undefined; }
}

function runPayload(cfg: QaConfig, run: RunSummary, kb: KnowledgeStore) {
  return {
    project: { name: cfg.name, baseURL: cfg.baseURL },
    run: {
      ...run,
      results: run.results.map((t) => ({ ...t, signature: t.status === 'passed' || t.status === 'skipped' ? undefined : failureSignature(t.file, t.error ?? t.status) })),
    },
    flakyTests: kb.intermittent().map((f) => f.id),
  };
}

/** After `qa run`: send the run. Returns a one-line status for the console. */
export async function pushRun(cfg: QaConfig, run: RunSummary, kb: KnowledgeStore): Promise<void> {
  if (!cfg.hub) return;
  try {
    const r = await call(cfg, 'POST', '/runs', runPayload(cfg, run, kb));
    const i = r.issues ?? {};
    log.info(`  hub: run sent → ${cfg.hub.url}${r.url}` + (i.opened || i.reopened || i.resolved ? `  (issues: ${i.opened} new, ${i.reopened} reopened, ${i.resolved} resolved)` : ''));
  } catch (e) {
    log.warn(`  hub: could not send run (${(e as Error).message})`);
  }
}

/** After proposals are created or decided (approve / reject / deploy). */
export async function pushProposals(cfg: QaConfig, proposals: Proposal[]): Promise<void> {
  if (!cfg.hub || !proposals.length) return;
  try {
    const r = await call(cfg, 'POST', '/proposals', { proposals, policy: policyPayload(cfg) });
    log.info(`  hub: ${r.saved} proposal(s) sent`);
  } catch (e) {
    log.warn(`  hub: could not send proposals (${(e as Error).message})`);
  }
}

/** `qa hub test`: check the URL and token. */
export async function hubTest(cfg: QaConfig) {
  if (!cfg.hub) throw new Error('No hub configured. Add a `hub:` section to qa.config.yaml (url, tokenEnv).');
  const r = await call(cfg, 'GET', '/whoami');
  log.ok(`Connected to ${cfg.hub.url} as project "${r.project}".`);
}

/**
 * `qa hub push`: send everything this project already has: every recorded run (oldest first, so
 * issues open and resolve in the right order) and every proposal. Safe to repeat.
 */
export async function hubPushAll(cfg: QaConfig, kb: KnowledgeStore) {
  if (!cfg.hub) throw new Error('No hub configured. Add a `hub:` section to qa.config.yaml (url, tokenEnv).');
  const root = cfg.root;
  const lastRun = (() => { try { return JSON.parse(fs.readFileSync(path.join(stateDir(root), 'last-run.json'), 'utf8')) as RunSummary; } catch { return undefined; } })();
  let sent = 0, skipped = 0;
  for (const rec of kb.data.runs) {
    const report = path.join(stateDir(root), 'runs', rec.runId, 'report.json');
    const parsed = parseReport(root, path.join(root, cfg.testDir), report);
    if (!parsed.found) { skipped++; continue; }
    const run: RunSummary = {
      runId: rec.runId, startedAt: rec.at, results: parsed.results, setupError: parsed.setupError,
      exitCode: lastRun?.runId === rec.runId ? lastRun.exitCode : 0,
      passed: parsed.results.filter((x) => x.status === 'passed').length,
      failed: parsed.results.filter((x) => x.status !== 'passed' && x.status !== 'skipped').length,
    };
    await call(cfg, 'POST', '/runs', runPayload(cfg, run, kb));
    sent++;
    log.ok(`Sent run ${rec.runId}: ${run.passed} passed, ${run.failed} failed`);
  }
  // Always sent (even with no proposals) so the hub learns this project's approval policy.
  const proposals = listProposals(root);
  const r = await call(cfg, 'POST', '/proposals', { proposals, policy: policyPayload(cfg) });
  if (proposals.length) log.ok(`Sent ${r.saved} proposal(s)`);
  log.info(`\n${sent} run(s) sent${skipped ? `, ${skipped} skipped (report file missing)` : ''}. Open ${cfg.hub.url} to see them.`);
}

interface Decision {
  id: string; proposal_id: string; kind: 'approve' | 'reject' | 'deploy';
  candidate_label: string | null; diff_hash: string | null; comment: string | null;
  decided_by_email: string; decided_by_name: string; created_at: string;
}

/**
 * `qa hub sync [--deploy]`: apply decisions made in the hub. Approvals are checked against the
 * candidate's diff hash, so the agent only applies exactly the change the person looked at.
 * Deploy requests are only carried out with --deploy (deploying changes git branches here).
 * Returns how many decisions were handled.
 */
export async function hubSync(cfg: QaConfig, policy: Policy, kb: KnowledgeStore, opts: { deploy: boolean; lastRun?: RunSummary }): Promise<number> {
  if (!cfg.hub) throw new Error('No hub configured. Add a `hub:` section to qa.config.yaml (url, tokenEnv).');
  const root = cfg.root;
  const { decisions } = (await call(cfg, 'GET', '/decisions')) as { decisions: Decision[] };
  if (!decisions.length) { log.info('No decisions waiting in the hub.'); return 0; }
  let handled = 0, held = 0;
  for (const d of decisions) {
    const who = `${d.decided_by_name} <${d.decided_by_email}>`;
    if (d.kind === 'deploy' && !opts.deploy) {
      held++;
      log.warn(`Deploy of ${d.proposal_id} requested by ${who}: not done. Run "qa hub sync --deploy" to deploy it.`);
      continue;
    }
    let ok = true, message = '';
    let proposal: Proposal | undefined;
    try {
      const p = loadProposal(root, d.proposal_id);
      if (!p) throw new Error(`Proposal ${d.proposal_id} is not in this project's .qa-agent folder`);
      if (d.kind === 'approve') {
        const c = p.candidates.find((x) => x.label === d.candidate_label);
        if (!c) throw new Error(`Candidate ${d.candidate_label} does not exist in proposal ${p.id}`);
        if (d.diff_hash && c.diffHash !== d.diff_hash) throw new Error(`Candidate ${c.label}'s code change is not the one shown in the hub (diff hash differs). Nothing approved.`);
        proposal = approve(root, policy, kb, p.id, d.decided_by_email, c.label, [d.comment, '(via QA Hub)'].filter(Boolean).join(' '));
        message = `Approved candidate ${c.label} (${c.agent}). Status: ${proposal.status} (${proposal.approvals.length}/${policy.approval.min_approvals} approvals).`;
        await alertDecision(cfg, proposal);
      } else if (d.kind === 'reject') {
        proposal = reject(root, policy, kb, p.id, d.decided_by_email, d.comment ?? '');
        message = `Rejected. The agent learned from the reason: "${d.comment}"`;
        await alertDecision(cfg, proposal);
      } else {
        proposal = await deploy(cfg, policy, p, d.decided_by_email, opts.lastRun);
        ok = !!proposal.deploy?.ok;
        message = ok ? `Deployed on branch ${proposal.deploy?.branch ?? '?'}${proposal.deploy?.commit ? ` (${proposal.deploy.commit.slice(0, 10)})` : ''}.`
          : `Deploy failed: ${(proposal.deploy?.output ?? '').slice(-800)}`;
        await alertDeploy(cfg, proposal);
      }
    } catch (e) {
      ok = false;
      message = (e as Error).message;
      proposal = loadProposal(root, d.proposal_id) ?? undefined;
    }
    (ok ? log.ok : log.bad)(`${d.kind} ${d.proposal_id} by ${who}: ${message}`);
    handled++;
    try {
      await call(cfg, 'POST', `/decisions/${d.id}/result`, { ok, message, proposal, policy: policyPayload(cfg) });
    } catch (e) {
      // e.g. the decision was withdrawn in the hub while we applied it: still send the proposal's real state.
      log.warn(`  hub: could not report the result (${(e as Error).message})`);
      if (proposal) await pushProposals(cfg, [proposal]);
    }
  }
  log.info(`\n${handled} decision(s) applied${held ? `, ${held} deploy request(s) waiting for --deploy` : ''}.`);
  return handled;
}

/** `qa hub sync --watch [seconds]`: keep checking until Ctrl+C. */
export async function hubWatch(cfg: QaConfig, policy: Policy, kb: KnowledgeStore, opts: { deploy: boolean; lastRun: () => RunSummary | undefined; seconds: number }) {
  const seconds = Math.max(15, opts.seconds);
  log.info(`Checking ${cfg.hub?.url} for decisions every ${seconds}s. Press Ctrl+C to stop.`);
  for (;;) {
    try { await hubSync(cfg, policy, kb, { deploy: opts.deploy, lastRun: opts.lastRun() }); }
    catch (e) { log.warn(`hub: ${(e as Error).message}`); }
    await new Promise((r) => setTimeout(r, seconds * 1000));
  }
}
