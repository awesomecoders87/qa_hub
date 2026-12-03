import { completeJson, modelFor, type LlmProvider } from '../llm.ts';
import { conductBlock, type Policy } from '../policy.ts';
import type { Candidate, FailureRecord, QaConfig, TriageResult } from '../types.ts';
import { featureSpecs } from './triage.ts';

/**
 * Blind LLM review of the qualified candidates. Agent names are hidden and order is
 * shuffled to reduce self-preference and position bias. Scores 0–30 feed the final ranking;
 * objective verification (tests, policy, size) contributes the other 70.
 */
export async function judge(cfg: QaConfig, policy: Policy, llm: LlmProvider, f: FailureRecord, t: TriageResult, cands: Candidate[]) {
  if (!cands.length) return;
  const shuffled = [...cands].sort(() => Math.random() - 0.5);
  const body = shuffled.map((c) =>
    `### Candidate ${c.label}\nSummary: ${c.summary}\nRoot cause claimed: ${c.rootCause}\nVerification: target test ${c.verification?.targetPassed ? 'PASSES' : 'FAILS'}, suite ${c.verification?.suitePassed} passed / ${c.verification?.suiteFailed} failed\nDiff:\n${c.diff}`).join('\n\n');

  const out = await completeJson<{ scores: Record<string, { correctness: number; minimality: number; maintainability: number; risk: number; notes: string }>; winner: string }>(llm, {
    role: 'judge',
    model: modelFor(cfg, 'judge'),
    system: `You are a principal engineer doing code review of competing fixes for the same failure. Judge strictly against the spec and the policy.
Score each candidate 0–10 on: correctness (fixes the real root cause per spec), minimality (no unrelated change), maintainability (clear, idiomatic), risk (10 = very low risk of side effects).
Penalise any sign of overreach, test weakening, or changes outside the failing behaviour.
${conductBlock(policy)}
Reply with ONLY JSON: {"scores":{"A":{"correctness":0,"minimality":0,"maintainability":0,"risk":0,"notes":"..."}},"winner":"A"}`,
    prompt: `FAILURE: ${f.testId}\n${f.error}\nTRIAGE: ${t.classification} — ${t.explanation}\n\nSPECS:\n${featureSpecs(cfg)}\n\n${body}`,
    meta: { labels: cands.map((c) => c.label), agents: Object.fromEntries(cands.map((c) => [c.label, c.agent])) },
  });

  for (const c of cands) {
    const s = out.scores?.[c.label];
    if (!s) continue;
    const avg = (s.correctness * 0.4 + s.minimality * 0.2 + s.maintainability * 0.15 + s.risk * 0.25);
    c.judgeScore = Math.round(avg * 3 * 10) / 10; // 0–30
    c.judgeNotes = s.notes;
  }
}
