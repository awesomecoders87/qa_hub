import type { LlmProvider } from './llm.ts';
import { checkPatch, type Policy } from './policy.ts';
import type { KnowledgeStore } from './knowledge.ts';
import { triage } from './agents/triage.ts';
import { proposeFix, type FixDraft } from './agents/fixer.ts';
import { judge } from './agents/judge.ts';
import { runPlaywright } from './runner.ts';
import { createSandbox, planEdits, writeEdits } from './workspace.ts';
import { loadProposal, saveProposal } from './proposals.ts';
import { audit } from './audit.ts';
import { log, now, shortId } from './util.ts';
import type { Candidate, FailureRecord, Proposal, QaConfig, RunSummary, TriageResult, Verification } from './types.ts';

/** Apply a candidate in an isolated sandbox: run the failing test, then the full suite. */
async function verify(cfg: QaConfig, draft: FixDraft, f: FailureRecord, baseline: RunSummary, tag: string): Promise<Verification> {
  const sbx = createSandbox(cfg.root, tag);
  try {
    const planned = planEdits(sbx.dir, draft.edits);
    writeEdits(sbx.dir, planned);
    const target = await runPlaywright(cfg, { root: sbx.dir, file: f.file, title: f.title });
    const targetPassed = target.results.some((r) => r.id === f.testId && r.status === 'passed');
    const full = await runPlaywright(cfg, { root: sbx.dir });
    const before = new Set(baseline.results.filter((r) => r.status === 'passed').map((r) => r.id));
    const regressions = full.results.filter((r) => before.has(r.id) && r.status !== 'passed').map((r) => r.id);
    const targetErr = target.results.find((r) => r.id === f.testId)?.error;
    return {
      applied: true, targetPassed, suitePassed: full.passed, suiteFailed: full.failed, regressions,
      log: (targetPassed ? 'target test passed' : 'target test still failing: ' + (targetErr ?? target.setupError ?? '')).slice(0, 1500),
    };
  } catch (e) {
    return { applied: false, applyError: (e as Error).message, targetPassed: false, suitePassed: 0, suiteFailed: 0, regressions: [], log: (e as Error).message };
  } finally {
    sbx.dispose();
  }
}

function precedentFor(cfg: QaConfig, kb: KnowledgeStore, sig: string): string {
  const ids = kb.data.signatures[sig]?.resolvedBy ?? [];
  for (const id of ids.slice().reverse()) {
    const p = loadProposal(cfg.root, id);
    const c = p?.chosen != null ? p.candidates[p.chosen] : undefined;
    if (c) return `Proposal ${p!.id} (approved by ${p!.approvals.map((a) => a.by).join(', ')}): ${c.summary}\n${c.diff}`;
  }
  return '';
}

export async function fixFailure(
  cfg: QaConfig, policy: Policy, kb: KnowledgeStore, llm: LlmProvider,
  f: FailureRecord, baseline: RunSummary, mode: 'single' | 'arena',
): Promise<Proposal> {
  const id = 'P-' + shortId();
  log.step(`[${id}] Triage: ${f.testId}`);
  const sig = kb.seeSignature(f.signature);
  const t: TriageResult = await triage(cfg, policy, kb, llm, f);
  sig.classification = t.classification;
  log.info(`   → ${t.classification} (${Math.round(t.confidence * 100)}%): ${t.explanation}`);

  const proposal: Proposal = {
    id, createdAt: now(), status: 'needs_human', mode, failure: f, triage: t,
    candidates: [], recommended: null, approvals: [],
  };

  if (t.classification === 'flaky' || t.classification === 'environment') {
    saveProposal(cfg.root, proposal);
    audit(cfg.root, 'proposal.diagnosis_only', { id, test: f.testId, classification: t.classification });
    kb.save();
    return proposal;
  }

  const agents = mode === 'arena'
    ? cfg.arena.agents
    : (() => {
        const best = kb.bestStrategy(cfg.arena.agents.map((a) => a.strategy));
        return [cfg.arena.agents.find((a) => a.strategy === best)!];
      })();
  log.step(`[${id}] ${mode === 'arena' ? 'Arena' : 'Fixer'}: ${agents.map((a) => `${a.name}(${a.strategy})`).join(' vs ')}`);

  const precedent = precedentFor(cfg, kb, f.signature);
  const drafts = await Promise.all(agents.map((a) => proposeFix(cfg, policy, kb, llm, a, f, t, precedent)));

  const cands: Candidate[] = [];
  for (let i = 0; i < drafts.length; i++) {
    const d = drafts[i];
    const label = String.fromCharCode(65 + i);
    const c: Candidate = {
      label, agent: d.agent, strategy: d.strategy, model: d.model, summary: d.summary, rootCause: d.rootCause,
      confidence: d.confidence, edits: d.edits, diff: '', diffHash: '', lesson: d.lesson, usedSkills: d.usedSkills,
      policy: { passed: false, violations: [], warnings: [], stats: { files: 0, added: 0, removed: 0 } },
      objectiveScore: 0, judgeScore: 0, judgeNotes: '', score: 0, disqualified: false, reasons: [],
    };
    kb.strategy(d.strategy).entries++;
    kb.model(d.model).entries++;
    if (d.error) { c.disqualified = true; c.reasons.push('agent error: ' + d.error); cands.push(c); continue; }

    try {
      const planned = planEdits(cfg.root, d.edits);
      c.diff = planned.diff; c.diffHash = planned.diffHash;
      c.policy = checkPatch(policy, t.classification, d.edits, planned.files);
    } catch (e) {
      c.disqualified = true; c.reasons.push('patch does not apply: ' + (e as Error).message); cands.push(c); continue;
    }
    if (!c.policy.passed) {
      c.disqualified = true; c.reasons.push(...c.policy.violations.map((v) => 'policy: ' + v));
      log.bad(`   ${label} ${d.agent}: blocked by policy — ${c.policy.violations[0]}`);
      cands.push(c); continue;
    }

    log.step(`   ${label} ${d.agent}: verifying in sandbox…`);
    c.verification = await verify(cfg, d, f, baseline, `${id}-${label}`);
    const v = c.verification;
    if (!v.applied) { c.disqualified = true; c.reasons.push('sandbox apply failed: ' + v.applyError); }
    else if (!v.targetPassed) { c.disqualified = true; c.reasons.push('failing test still fails'); }
    else if (v.regressions.length) { c.disqualified = true; c.reasons.push('regressions: ' + v.regressions.join('; ')); }

    if (!c.disqualified) {
      const lines = c.policy.stats.added + c.policy.stats.removed;
      c.objectiveScore = Math.round((50
        + 10 * Math.max(0, 1 - lines / policy.change_limits.max_changed_lines)
        + 10 * Math.max(0, 1 - (c.policy.stats.files - 1) / policy.change_limits.max_files_per_patch)) * 10) / 10;
      log.ok(`   ${label} ${d.agent}: target passes, ${v.suitePassed} passed / ${v.suiteFailed} failed, no regressions`);
    } else log.bad(`   ${label} ${d.agent}: disqualified — ${c.reasons[0]}`);
    cands.push(c);
  }

  const qualified = cands.filter((c) => !c.disqualified);
  if (qualified.length) {
    try { await judge(cfg, policy, llm, f, t, qualified); }
    catch (e) { log.warn('Judge failed, ranking on objective score only: ' + (e as Error).message); }
  }
  for (const c of cands) c.score = c.disqualified ? 0 : Math.round((c.objectiveScore + c.judgeScore) * 10) / 10;

  proposal.candidates = cands;
  if (qualified.length) {
    const best = cands.reduce((bi, c, i) => (!c.disqualified && c.score > (cands[bi].disqualified ? -1 : cands[bi].score) ? i : bi), cands.findIndex((c) => !c.disqualified));
    proposal.recommended = best;
    proposal.status = 'pending';
    if (mode === 'arena') { kb.strategy(cands[best].strategy).wins++; kb.model(cands[best].model).wins++; }
  }

  saveProposal(cfg.root, proposal);
  audit(cfg.root, 'proposal.created', {
    id, test: f.testId, classification: t.classification, mode,
    candidates: cands.map((c) => ({ label: c.label, agent: c.agent, score: c.score, disqualified: c.disqualified, diffHash: c.diffHash })),
    recommended: proposal.recommended,
  });
  kb.save();
  return proposal;
}
