import path from 'node:path';
import { stateDir } from './config.ts';
import { audit } from './audit.ts';
import { log, readJson, sha, writeJson } from './util.ts';
import type { AlertEvent, Proposal, QaConfig, RunSummary } from './types.ts';

/**
 * Slack + Microsoft Teams alerts via incoming webhooks.
 * - Webhook URLs are read from environment variables (they are secrets).
 * - Alerts never break the pipeline: failures are logged and audited, not thrown.
 * - Messages carry summaries and the exact CLI command to act on; no code diffs or
 *   raw error dumps leave the machine.
 * Approval itself stays in the CLI so it lands in the signed audit trail.
 */
export interface Alert {
  event: AlertEvent | 'test';
  title: string;
  severity: 'info' | 'success' | 'warning' | 'error';
  text: string;
  facts: [string, string][];
  command?: string;
}

const EMOJI = { info: 'ℹ️', success: '✅', warning: '⚠️', error: '🚨' };
const TEAMS_COLOR = { info: 'Accent', success: 'Good', warning: 'Warning', error: 'Attention' } as const;

function webhook(c?: { webhookEnv?: string; webhookUrl?: string }): string | undefined {
  if (!c) return undefined;
  if (c.webhookEnv && process.env[c.webhookEnv]) return process.env[c.webhookEnv];
  return c.webhookUrl;
}

export function slackPayload(a: Alert, cfg: QaConfig) {
  const blocks: unknown[] = [
    { type: 'header', text: { type: 'plain_text', text: `${EMOJI[a.severity]} ${a.title}`.slice(0, 150), emoji: true } },
    { type: 'section', text: { type: 'mrkdwn', text: `${cfg.alerts.mention ? cfg.alerts.mention + ' ' : ''}${a.text}`.slice(0, 2900) } },
  ];
  if (a.facts.length) blocks.push({ type: 'section', fields: a.facts.slice(0, 10).map(([k, v]) => ({ type: 'mrkdwn', text: `*${k}*\n${v}`.slice(0, 1900) })) });
  if (a.command) blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '`' + a.command + '`' }] });
  if (cfg.alerts.reportUrl) blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open QA report' }, url: cfg.alerts.reportUrl }] });
  blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `QA Agent · ${cfg.name} · ${a.event}` }] });
  return { text: `${EMOJI[a.severity]} ${a.title}`, blocks };
}

/** Adaptive Card wrapped for Teams Workflows webhooks (also accepted by legacy incoming webhooks). */
export function teamsPayload(a: Alert, cfg: QaConfig) {
  const body: unknown[] = [
    { type: 'TextBlock', text: `${EMOJI[a.severity]} ${a.title}`, weight: 'Bolder', size: 'Medium', color: TEAMS_COLOR[a.severity], wrap: true },
    { type: 'TextBlock', text: `${cfg.alerts.mention ? cfg.alerts.mention + ' ' : ''}${a.text}`.replace(/\*([^*\n]+)\*/g, '**$1**').replace(/\n/g, '\n\n'), wrap: true },
  ];
  if (a.facts.length) body.push({ type: 'FactSet', facts: a.facts.map(([title, value]) => ({ title, value })) });
  if (a.command) body.push({ type: 'TextBlock', text: a.command, fontType: 'Monospace', wrap: true, isSubtle: true });
  body.push({ type: 'TextBlock', text: `QA Agent · ${cfg.name} · ${a.event}`, size: 'Small', isSubtle: true, wrap: true });
  return {
    type: 'message',
    attachments: [{
      contentType: 'application/vnd.microsoft.card.adaptive',
      contentUrl: null,
      content: {
        $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
        type: 'AdaptiveCard', version: '1.4', msteams: { width: 'Full' }, body,
        actions: cfg.alerts.reportUrl ? [{ type: 'Action.OpenUrl', title: 'Open QA report', url: cfg.alerts.reportUrl }] : [],
      },
    }],
  };
}

async function post(url: string, payload: unknown) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
}

/** Send to every configured channel. Returns a list of "channel: ok|error" lines. */
export async function sendAlert(cfg: QaConfig, a: Alert, force = false): Promise<string[]> {
  if (!force && a.event !== 'test' && !cfg.alerts.events.includes(a.event)) return [];
  const targets: [string, string | undefined, unknown][] = [
    ['slack', webhook(cfg.alerts.slack), slackPayload(a, cfg)],
    ['teams', webhook(cfg.alerts.teams), teamsPayload(a, cfg)],
  ];
  const results: string[] = [];
  for (const [name, url, payload] of targets) {
    if (!url) continue;
    try {
      await post(url, payload);
      results.push(`${name}: sent`);
      audit(cfg.root, 'alert.sent', { channel: name, event: a.event, title: a.title });
    } catch (e) {
      results.push(`${name}: FAILED ${(e as Error).message}`);
      log.warn(`${name} alert failed: ${(e as Error).message}`);
      audit(cfg.root, 'alert.failed', { channel: name, event: a.event, error: (e as Error).message });
    }
  }
  return results;
}

export const alertsConfigured = (cfg: QaConfig) => !!(webhook(cfg.alerts.slack) || webhook(cfg.alerts.teams));

// ── Event builders ───────────────────────────────────────────────────────────

const short = (s: string, n = 160) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export async function alertRun(cfg: QaConfig, run: RunSummary) {
  const failing = run.results.filter((r) => r.status !== 'passed' && r.status !== 'skipped').map((r) => r.id).sort();
  const stateFile = path.join(stateDir(cfg.root), 'alert-state.json');
  const state = readJson<{ failingHash?: string; failing?: number }>(stateFile, {});
  const hash = sha(failing.join('\n'), 16);
  writeJson(stateFile, { failingHash: hash, failing: failing.length });

  if (run.setupError && !run.results.length) {
    return sendAlert(cfg, { event: 'run.failed', severity: 'error', title: `QA run could not start — ${cfg.name}`, text: short(run.setupError, 400), facts: [['Run', run.runId]] });
  }
  if (!failing.length) {
    if ((state.failing ?? 0) > 0) return sendAlert(cfg, { event: 'run.recovered', severity: 'success', title: `All ${run.passed} tests passing again — ${cfg.name}`, text: `Previously ${state.failing} failing.`, facts: [['Run', run.runId]] });
    return [];
  }
  if (cfg.alerts.onlyOnChange && state.failingHash === hash) return [];
  return sendAlert(cfg, {
    event: 'run.failed', severity: 'error',
    title: `${failing.length} failing test${failing.length > 1 ? 's' : ''} — ${cfg.name}`,
    text: failing.slice(0, 8).map((f) => '• ' + short(f, 140)).join('\n') + (failing.length > 8 ? `\n…and ${failing.length - 8} more` : ''),
    facts: [['Passed', String(run.passed)], ['Failed', String(run.failed)], ['Run', run.runId]],
    command: 'qa fix --arena',
  });
}

export function alertProposal(cfg: QaConfig, p: Proposal) {
  const rec = p.recommended != null ? p.candidates[p.recommended] : undefined;
  const ranking = p.candidates.map((c) => `${c.label} ${c.agent} (${c.model.split(':').pop()}): ${c.disqualified ? 'disqualified — ' + short(c.reasons[0] ?? '', 70) : c.score}`).join('\n');
  if (!rec) {
    return sendAlert(cfg, {
      event: 'proposal.needs_human', severity: 'warning',
      title: `Needs a human: ${short(p.failure.title, 80)}`,
      text: `*${p.triage.classification}* — ${short(p.triage.explanation, 400)}${ranking ? '\n' + ranking : ''}`,
      facts: [['Proposal', p.id], ['Test', short(p.failure.testId, 120)]],
      command: `qa show ${p.id}`,
    });
  }
  return sendAlert(cfg, {
    event: 'proposal.created', severity: 'info',
    title: `Fix awaiting approval: ${short(p.failure.title, 80)}`,
    text: `*${p.triage.classification}* — ${short(p.triage.explanation, 300)}\n*Recommended ${rec.label} (${rec.agent}, ${rec.model}):* ${short(rec.summary, 200)}${p.candidates.length > 1 ? '\n' + ranking : ''}`,
    facts: [['Proposal', p.id], ['Mode', p.mode], ['Score', String(rec.score)], ['Change', `+${rec.policy.stats.added}/-${rec.policy.stats.removed} lines`]],
    command: `qa show ${p.id}   ·   qa approve ${p.id} --by <you>`,
  });
}

export function alertDecision(cfg: QaConfig, p: Proposal) {
  const c = p.chosen != null ? p.candidates[p.chosen] : undefined;
  if (p.status === 'rejected') {
    return sendAlert(cfg, { event: 'proposal.rejected', severity: 'warning', title: `Fix rejected: ${short(p.failure.title, 80)}`, text: `${p.rejection!.by}: ${short(p.rejection!.reason, 300)}\nThe agent learned this as a guardrail.`, facts: [['Proposal', p.id]] });
  }
  return sendAlert(cfg, {
    event: 'proposal.approved', severity: 'info', title: `Fix approved: ${short(p.failure.title, 80)}`,
    text: `${p.approvals.map((a) => a.by).join(', ')} approved candidate ${c?.label} (${c?.agent}) — ${p.approvals.length} approval(s), status *${p.status}*.`,
    facts: [['Proposal', p.id]], command: p.status === 'approved' ? `qa deploy ${p.id} --by <you>` : undefined,
  });
}

export function alertDeploy(cfg: QaConfig, p: Proposal) {
  const c = p.candidates[p.chosen!];
  const ok = p.deploy?.ok;
  return sendAlert(cfg, {
    event: ok ? 'deploy.succeeded' : 'deploy.failed', severity: ok ? 'success' : 'error',
    title: ok ? `Deployed fix: ${short(c.summary, 90)}` : `Deploy failed: ${short(c.summary, 90)}`,
    text: ok ? `Branch \`${p.deploy!.branch}\` commit \`${p.deploy!.commit}\`. Approved by ${p.approvals.map((a) => a.by).join(', ')}.` : short(p.deploy?.output.split('\n').pop() ?? '', 400),
    facts: [['Proposal', p.id], ['By', p.deploy?.by ?? '']],
  });
}
