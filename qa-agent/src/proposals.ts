import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './config.ts';
import { audit } from './audit.ts';
import { planEdits } from './workspace.ts';
import type { KnowledgeStore } from './knowledge.ts';
import type { Policy } from './policy.ts';
import { now, readJson, writeJson } from './util.ts';
import type { Proposal } from './types.ts';

const dir = (root: string) => path.join(stateDir(root), 'proposals');

export function saveProposal(root: string, p: Proposal) {
  writeJson(path.join(dir(root), p.id + '.json'), p);
  fs.writeFileSync(path.join(dir(root), p.id + '.md'), renderProposal(p));
}
export function loadProposal(root: string, id: string): Proposal | undefined {
  const f = path.join(dir(root), id + '.json');
  return fs.existsSync(f) ? readJson<Proposal>(f, undefined as unknown as Proposal) : undefined;
}
export function listProposals(root: string): Proposal[] {
  if (!fs.existsSync(dir(root))) return [];
  return fs.readdirSync(dir(root)).filter((f) => f.endsWith('.json'))
    .map((f) => readJson<Proposal>(path.join(dir(root), f), undefined as unknown as Proposal))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function renderProposal(p: Proposal): string {
  const L: string[] = [];
  L.push(`# Proposal ${p.id} — ${p.status.toUpperCase()}`, '');
  L.push(`**Failing test:** \`${p.failure.testId}\`  `, `**Mode:** ${p.mode}  `, `**Created:** ${p.createdAt}`, '');
  L.push('## Error', '```', p.failure.error.slice(0, 1500), '```', '');
  L.push('## Triage', `**${p.triage.classification}** (confidence ${Math.round(p.triage.confidence * 100)}%) — ${p.triage.explanation}`);
  if (p.triage.specEvidence) L.push('', `> Spec: ${p.triage.specEvidence}`);
  L.push('');
  if (!p.candidates.length) {
    L.push('_No code change proposed. This needs a human decision (see triage)._');
    return L.join('\n');
  }
  L.push('## Candidates', '', '| | Agent | Strategy | Score | Objective | Judge | Lines | Result |', '|---|---|---|---|---|---|---|---|');
  p.candidates.forEach((c, i) => {
    const mark = i === p.recommended ? '⭐' : '';
    const res = c.disqualified ? '❌ ' + c.reasons[0] : '✅ verified';
    L.push(`| ${mark}${c.label} | ${c.agent} | ${c.strategy} | **${c.score}** | ${c.objectiveScore} | ${c.judgeScore} | +${c.policy.stats.added}/-${c.policy.stats.removed} | ${res.replace(/\|/g, '/')} |`);
  });
  L.push('');
  for (const c of p.candidates) {
    L.push(`### ${c.label}. ${c.agent} (${c.strategy}, ${c.model})${p.candidates.indexOf(c) === p.recommended ? ' — RECOMMENDED' : ''}`);
    L.push(`- **Summary:** ${c.summary || '—'}`, `- **Root cause:** ${c.rootCause || '—'}`, `- **Agent confidence:** ${c.confidence}`);
    if (c.judgeNotes) L.push(`- **Judge:** ${c.judgeNotes}`);
    if (c.reasons.length) L.push(`- **Disqualified because:** ${c.reasons.join('; ')}`);
    if (c.policy.warnings.length) L.push(`- **Policy warnings:** ${c.policy.warnings.join('; ')}`);
    if (c.verification) L.push(`- **Sandbox verification:** ${c.verification.log}; suite ${c.verification.suitePassed} passed / ${c.verification.suiteFailed} failed`);
    if (c.diff) L.push('', '```diff', c.diff.trim(), '```');
    L.push('');
  }
  if (p.approvals.length) L.push('## Approvals', ...p.approvals.map((a) => `- ${a.by} at ${a.at}${a.comment ? ' — ' + a.comment : ''}`), '');
  if (p.rejection) L.push('## Rejected', `- ${p.rejection.by} at ${p.rejection.at}: ${p.rejection.reason}`, '');
  if (p.deploy) L.push('## Deploy', `- ${p.deploy.ok ? '✅' : '❌'} by ${p.deploy.by} at ${p.deploy.at} on \`${p.deploy.branch}\` ${p.deploy.commit ?? ''}`, '');
  return L.join('\n');
}

const expired = (p: Proposal, policy: Policy) =>
  Date.now() - Date.parse(p.createdAt) > policy.approval.expire_hours * 3600_000;

/** Human approval. The approved diff hash is pinned, so the patch cannot change after approval. */
export function approve(root: string, policy: Policy, kb: KnowledgeStore, id: string, by: string, candidate?: string, comment?: string): Proposal {
  const p = loadProposal(root, id);
  if (!p) throw new Error(`No proposal ${id}`);
  if (!by?.trim()) throw new Error('Approver name is required (--by <name>)');
  if (policy.approval.forbidden_approvers.map((x) => x.toLowerCase()).includes(by.toLowerCase())) throw new Error(`"${by}" may not approve changes (separation of duties)`);
  if (!['pending', 'approved'].includes(p.status)) throw new Error(`Proposal is ${p.status}; only pending proposals can be approved`);
  if (expired(p, policy)) throw new Error(`Proposal is older than ${policy.approval.expire_hours}h; re-run "qa fix" to get a fresh, re-verified proposal`);
  if (p.approvals.some((a) => a.by.toLowerCase() === by.toLowerCase())) throw new Error(`${by} has already approved this proposal`);

  const idx = candidate ? p.candidates.findIndex((c) => c.label === candidate.toUpperCase()) : p.chosen ?? p.recommended ?? -1;
  const c = p.candidates[idx];
  if (!c) throw new Error('No such candidate');
  if (p.chosen != null && p.chosen !== idx) throw new Error(`Another approver already chose candidate ${p.candidates[p.chosen].label}`);
  if (c.disqualified && !policy.approval.allow_approving_disqualified) throw new Error(`Candidate ${c.label} was disqualified (${c.reasons[0]}); policy forbids approving it`);

  p.chosen = idx;
  p.approvedDiffHash = c.diffHash;
  p.approvals.push({ by, at: now(), comment });
  const done = p.approvals.length >= policy.approval.min_approvals;
  if (done) {
    p.status = 'approved';
    // ── learning from human approval ──
    kb.strategy(c.strategy).approvals++;
    kb.model(c.model).approvals++;
    kb.creditSkills(c.usedSkills, true);
    if (c.lesson) kb.learnLesson(c.lesson, p.id);
    const sig = kb.data.signatures[p.failure.signature];
    if (sig && !sig.resolvedBy.includes(p.id)) sig.resolvedBy.push(p.id);
    kb.save();
  }
  saveProposal(root, p);
  audit(root, 'proposal.approved', { id, candidate: c.label, agent: c.agent, diffHash: c.diffHash, approvals: p.approvals.length, required: policy.approval.min_approvals, comment }, by);
  return p;
}

export function reject(root: string, policy: Policy, kb: KnowledgeStore, id: string, by: string, reason: string): Proposal {
  const p = loadProposal(root, id);
  if (!p) throw new Error(`No proposal ${id}`);
  if (!by?.trim() || !reason?.trim()) throw new Error('--by and --reason are required (the reason teaches the agent)');
  if (['deployed'].includes(p.status)) throw new Error('Already deployed');
  p.status = 'rejected';
  p.rejection = { by, at: now(), reason };
  const c = p.candidates[p.chosen ?? p.recommended ?? -1];
  if (c) { kb.strategy(c.strategy).rejections++; kb.model(c.model).rejections++; kb.creditSkills(c.usedSkills, false); }
  kb.learnRejection(reason, p.id);
  kb.save();
  saveProposal(root, p);
  audit(root, 'proposal.rejected', { id, reason }, by);
  return p;
}

/** Re-derive the patch from current files and ensure it is byte-identical to what was approved. */
export function assertDeployable(root: string, policy: Policy, p: Proposal) {
  if (policy.approval.required && !['approved', 'deploy_failed'].includes(p.status)) throw new Error(`Proposal is "${p.status}". A human must approve it first: qa approve ${p.id} --by <name>`);
  if (p.approvals.length < policy.approval.min_approvals) throw new Error(`Needs ${policy.approval.min_approvals} approvals, has ${p.approvals.length}`);
  if (expired(p, policy)) throw new Error('Approval has expired; re-run the fix');
  const c = p.candidates[p.chosen!];
  const planned = planEdits(root, c.edits); // throws if code changed underneath (stale patch)
  if (planned.diffHash !== p.approvedDiffHash) throw new Error('Patch differs from the approved diff (code changed since approval). Re-run the fix.');
  return { candidate: c, planned };
}
