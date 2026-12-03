import fs from 'node:fs';
import path from 'node:path';
import { completeJson, modelFor, type LlmProvider } from '../llm.ts';
import { conductBlock, type Policy } from '../policy.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { collectFiles, fence } from '../util.ts';
import { featureSpecs } from './triage.ts';
import type { ArenaAgentConfig, FailureRecord, FileEdit, Lesson, QaConfig, StrategyId, TriageResult } from '../types.ts';

export const STRATEGIES: Record<StrategyId, string> = {
  surgeon: 'STRATEGY "surgeon": make the smallest possible change that makes the behaviour match the spec. Touch as few lines as possible. No refactoring at all.',
  'root-cause': 'STRATEGY "root-cause": find the underlying cause (not just the symptom at the failing line) and fix it where it originates, so related paths are also correct. Still minimal and within limits.',
  defensive: 'STRATEGY "defensive": fix the bug and also guard the closely related edge cases the spec names (invalid input, empty, boundaries) in the same function. Do not go beyond the failing feature.',
};

export interface FixDraft {
  agent: string; strategy: StrategyId; model: string;
  summary: string; rootCause: string; confidence: number;
  edits: FileEdit[]; lesson?: Lesson; usedSkills: string[];
  error?: string;
}

export async function proposeFix(
  cfg: QaConfig, policy: Policy, kb: KnowledgeStore, llm: LlmProvider,
  agent: ArenaAgentConfig, f: FailureRecord, t: TriageResult, precedent: string,
): Promise<FixDraft> {
  const skills = kb.skillsBlock(['fixing', 'guardrail']);
  const model = process.env.QA_MODEL_OVERRIDE ?? agent.model ?? modelFor(cfg, 'fixer');
  const target = t.classification === 'test_bug' ? 'the TEST file (the app is correct per spec)' : 'the APPLICATION code (the test is correct per spec)';
  const system = `You are "${agent.name}", an expert engineer fixing a failure found by automated QA.
${STRATEGIES[agent.strategy]}
You must fix ${target}.
${conductBlock(policy)}
${skills.text}
Edits are exact search/replace operations: "find" must be copied verbatim from the current file and occur exactly once; include enough surrounding context to be unique.
Reply with ONLY JSON:
{"summary":"one line","rootCause":"what is actually wrong and why","confidence":0-1,
 "edits":[{"file":"<path relative to project root>","find":"<exact existing text>","replace":"<new text>"}],
 "lesson":{"title":"short generalisable rule","category":"fixing","text":"what to do next time in similar situations","reinforces":"<existing skill id or omit>"}}`;

  const prompt = `FAILING TEST: ${f.testId}
ERROR:
${f.error}

TRIAGE: ${t.classification} (confidence ${t.confidence}) — ${t.explanation}
${t.specEvidence ? 'SPEC EVIDENCE: ' + t.specEvidence : ''}

${precedent ? 'PRECEDENT (an approved fix for the same failure signature earlier):\n' + precedent + '\n' : ''}
SPECS:
${featureSpecs(cfg)}

TEST FILE (${f.file}):
${fs.readFileSync(path.join(cfg.root, f.file), 'utf8')}

APP SOURCE:
${fence(collectFiles(cfg.root, cfg.sourceGlobs))}`;

  try {
    const out = await completeJson<Omit<FixDraft, 'agent' | 'strategy' | 'model' | 'usedSkills'>>(llm, {
      role: 'fixer', model, system, prompt,
      meta: { agent: agent.name, strategy: agent.strategy, testId: f.testId, classification: t.classification },
    });
    return {
      agent: agent.name, strategy: agent.strategy, model,
      summary: out.summary ?? '', rootCause: out.rootCause ?? '', confidence: out.confidence ?? 0.5,
      edits: out.edits ?? [], lesson: out.lesson, usedSkills: skills.ids,
    };
  } catch (e) {
    return { agent: agent.name, strategy: agent.strategy, model, summary: '', rootCause: '', confidence: 0, edits: [], usedSkills: skills.ids, error: (e as Error).message };
  }
}
