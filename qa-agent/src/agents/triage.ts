import fs from 'node:fs';
import path from 'node:path';
import { completeJson, modelFor, type LlmProvider } from '../llm.ts';
import { conductBlock, type Policy } from '../policy.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { runPlaywright } from '../runner.ts';
import { collectFiles, fence } from '../util.ts';
import type { FailureRecord, QaConfig, TriageResult } from '../types.ts';

const ENV_PATTERNS = [
  /ECONNREFUSED/, /net::ERR_CONNECTION/, /browserType\.launch/, /Executable doesn't exist/,
  /Timed out waiting \d+ms from config\.webServer/, /EADDRINUSE/, /ENOTFOUND/,
];

export function featureSpecs(cfg: QaConfig): string {
  const dir = path.join(cfg.root, cfg.featuresDir);
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).filter((f) => f.endsWith('.md'))
    .map((f) => `--- SPEC: ${f}\n${fs.readFileSync(path.join(dir, f), 'utf8')}`).join('\n\n');
}

/**
 * Decide what kind of failure this is. Objective checks first (environment errors,
 * flakiness via reruns), then an LLM judgement of app-bug vs test-bug against the spec.
 */
export async function triage(cfg: QaConfig, policy: Policy, kb: KnowledgeStore, llm: LlmProvider, f: FailureRecord): Promise<TriageResult> {
  if (ENV_PATTERNS.some((re) => re.test(f.error))) {
    return { classification: 'environment', confidence: 0.95, explanation: 'Error matches an infrastructure/environment pattern; no code change proposed.' };
  }

  let passes = 0;
  for (let i = 0; i < cfg.flakyReruns; i++) {
    const r = await runPlaywright(cfg, { file: f.file, title: f.title });
    if (r.results.some((x) => x.id === f.testId && x.status === 'passed')) passes++;
  }
  if (passes > 0) {
    return { classification: 'flaky', confidence: 0.9, rerunPasses: passes, rerunTotal: cfg.flakyReruns,
      explanation: `Passed ${passes}/${cfg.flakyReruns} reruns without any change — non-deterministic. Recommend quarantining and fixing waits/isolation; no code patch proposed.` };
  }

  const testSrc = fs.readFileSync(path.join(cfg.root, f.file), 'utf8');
  const out = await completeJson<{ classification: 'app_bug' | 'test_bug'; confidence: number; explanation: string; specEvidence: string }>(llm, {
    role: 'triage',
    model: modelFor(cfg, 'triage'),
    system: `You are a QA triage engineer. Decide whether a deterministic Playwright failure is an APP BUG (the application violates the spec) or a TEST BUG (the test is wrong about the spec, or uses a broken locator/flow). The spec is the source of truth. Quote the spec rule that decides it.
${conductBlock(policy)}
${kb.skillsBlock(['triage', 'guardrail']).text}
Reply with ONLY JSON: {"classification":"app_bug"|"test_bug","confidence":0-1,"explanation":"...","specEvidence":"<quoted spec line>"}`,
    prompt: `FAILING TEST: ${f.testId}\nERROR:\n${f.error}\n\nTEST FILE (${f.file}):\n${testSrc}\n\nSPECS:\n${featureSpecs(cfg)}\n\nAPP SOURCE:\n${fence(collectFiles(cfg.root, cfg.sourceGlobs))}`,
    meta: { testId: f.testId, title: f.title },
  });
  return { ...out, rerunPasses: 0, rerunTotal: cfg.flakyReruns };
}
