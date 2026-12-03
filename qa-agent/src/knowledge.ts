import path from 'node:path';
import { stateDir } from './config.ts';
import { now, readJson, sha, writeJson } from './util.ts';
import type { Policy } from './policy.ts';
import type { Lesson, StrategyId } from './types.ts';

/**
 * The agent's long-term memory. "Self-learning" here is explicit and inspectable:
 *  - Skills: generalised lessons distilled from fixes humans approved. They start as
 *    candidates, become active after enough evidence, and are retired if fixes that
 *    used them keep getting rejected. Active skills are injected into agent prompts.
 *  - Guardrails: reviewer rejection reasons, turned into "avoid" rules.
 *  - Strategy stats: approval/win rates per fixing strategy; single-agent mode picks
 *    the strategy with the best track record (a simple Bayesian bandit).
 *  - Failure signatures: recurring failures are recognised, and the previous
 *    approved fix is shown to the agents as precedent.
 *  - Flaky ledger: per-test pass/fail history across runs.
 * Nothing changes model weights; everything lives in .qa-agent/knowledge.json and can be
 * reviewed, edited or reset by a human.
 */
export interface Skill {
  id: string;
  title: string;
  category: Lesson['category'];
  text: string;
  status: 'candidate' | 'active' | 'retired';
  evidence: number;
  successes: number;
  failures: number;
  sources: string[];
  createdAt: string;
  updatedAt: string;
}

export interface StrategyStat { entries: number; wins: number; approvals: number; rejections: number }

export interface Knowledge {
  version: 1;
  skills: Record<string, Skill>;
  strategies: Record<string, StrategyStat>;
  /** Same track record per model, so you can see which model's fixes humans approve. */
  models: Record<string, StrategyStat>;
  signatures: Record<string, { count: number; firstSeen: string; lastSeen: string; classification?: string; resolvedBy: string[] }>;
  /** Keyed by test id, then by a fingerprint of the code under test: a test is only flaky if it
   *  both passed and failed against the SAME code (a fix turning red→green is not flakiness). */
  flaky: Record<string, { runs: number; fails: number; lastStatus: string; byCode: Record<string, { pass: number; fail: number }> }>;
  runs: { runId: string; at: string; passed: number; failed: number }[];
}

const EMPTY: Knowledge = { version: 1, skills: {}, strategies: {}, models: {}, signatures: {}, flaky: {}, runs: [] };

export class KnowledgeStore {
  data: Knowledge;
  private file: string;
  constructor(root: string, private policy: Policy) {
    this.file = process.env.QA_KNOWLEDGE ?? path.join(stateDir(root), 'knowledge.json');
    this.data = { ...EMPTY, ...readJson<Knowledge>(this.file, structuredClone(EMPTY)) };
  }
  save() { writeJson(this.file, this.data); }

  confidence(s: Skill) { return (s.successes + 1) / (s.successes + s.failures + 2); }

  /** Skills to inject into prompts: active ones, best first. */
  activeSkills(categories?: Lesson['category'][]): Skill[] {
    return Object.values(this.data.skills)
      .filter((s) => s.status === 'active' && (!categories || categories.includes(s.category)))
      .sort((a, b) => this.confidence(b) - this.confidence(a) || b.evidence - a.evidence)
      .slice(0, this.policy.learning.max_skills_in_prompt);
  }
  allSkills(): Skill[] { return Object.values(this.data.skills); }

  skillsBlock(categories?: Lesson['category'][]): { text: string; ids: string[] } {
    const skills = this.activeSkills(categories);
    const candidates = Object.values(this.data.skills).filter((s) => s.status === 'candidate').slice(0, 10);
    if (!skills.length && !candidates.length) return { text: 'LEARNED SKILLS: none yet.', ids: [] };
    const fmt = (s: Skill) => `- [${s.id}] (${s.category}, confidence ${this.confidence(s).toFixed(2)}) ${s.title}: ${s.text}`;
    return {
      text:
        'LEARNED SKILLS (from fixes humans approved / rejected on this project — follow them):\n' +
        (skills.length ? skills.map(fmt).join('\n') : '- none active yet') +
        (candidates.length ? '\nCANDIDATE LESSONS (unproven; reuse the id in "reinforces" if your lesson is the same):\n' + candidates.map(fmt).join('\n') : ''),
      ids: skills.map((s) => s.id),
    };
  }

  /** Record a lesson attached to an approved fix. Promotes candidates with enough evidence. */
  learnLesson(lesson: Lesson, source: string) {
    const existing = (lesson.reinforces && this.data.skills[lesson.reinforces]) ||
      Object.values(this.data.skills).find((s) => s.category === lesson.category && norm(s.title) === norm(lesson.title));
    const s: Skill = existing ?? {
      id: 'sk-' + sha(lesson.category + norm(lesson.title), 8),
      title: lesson.title, category: lesson.category, text: lesson.text,
      status: 'candidate', evidence: 0, successes: 0, failures: 0, sources: [], createdAt: now(), updatedAt: now(),
    };
    s.evidence += 1;
    s.successes += 1;
    if (!s.sources.includes(source)) s.sources.push(source);
    s.updatedAt = now();
    if (s.status === 'candidate' && s.evidence >= this.policy.learning.promote_after_evidence) s.status = 'active';
    this.data.skills[s.id] = s;
    return s;
  }

  /** Reviewer rejected a fix: turn the reason into an immediately active guardrail. */
  learnRejection(reason: string, source: string) {
    if (!this.policy.learning.learn_from_rejections || !reason.trim()) return;
    const id = 'gr-' + sha(norm(reason), 8);
    const s = this.data.skills[id] ?? {
      id, title: 'Reviewer guardrail', category: 'guardrail' as const, text: 'Reviewer feedback on a rejected fix: ' + reason.trim(),
      status: 'active' as const, evidence: 0, successes: 0, failures: 0, sources: [], createdAt: now(), updatedAt: now(),
    };
    s.evidence += 1; s.successes += 1; s.sources.push(source); s.updatedAt = now();
    this.data.skills[id] = s;
  }

  /** Feedback for skills that were in the prompt when a fix was approved/rejected. */
  creditSkills(ids: string[], approved: boolean) {
    for (const id of ids) {
      const s = this.data.skills[id];
      if (!s || s.category === 'guardrail') continue;
      approved ? s.successes++ : s.failures++;
      s.updatedAt = now();
      if (s.evidence >= 3 && this.confidence(s) < this.policy.learning.retire_below_confidence) s.status = 'retired';
    }
  }

  model(id: string): StrategyStat {
    return ((this.data.models ??= {})[id] ??= { entries: 0, wins: 0, approvals: 0, rejections: 0 });
  }

  strategy(id: string): StrategyStat {
    return (this.data.strategies[id] ??= { entries: 0, wins: 0, approvals: 0, rejections: 0 });
  }

  /** Thompson-style pick without randomness: highest posterior mean of approval rate. */
  bestStrategy(options: StrategyId[]): StrategyId {
    const score = (id: string) => { const s = this.strategy(id); return (s.approvals + s.wins * 0.5 + 1) / (s.approvals + s.rejections + s.wins * 0.5 + 2); };
    return [...options].sort((a, b) => score(b) - score(a))[0];
  }

  seeSignature(sig: string, classification?: string) {
    const e = (this.data.signatures[sig] ??= { count: 0, firstSeen: now(), lastSeen: now(), resolvedBy: [] });
    e.count++; e.lastSeen = now();
    if (classification) e.classification = classification;
    return e;
  }

  recordRun(runId: string, results: { id: string; status: string }[], codeHash: string) {
    let passed = 0, failed = 0;
    for (const r of results) {
      const f = (this.data.flaky[r.id] ??= { runs: 0, fails: 0, lastStatus: '', byCode: {} });
      f.byCode ??= {};
      const c = (f.byCode[codeHash] ??= { pass: 0, fail: 0 });
      f.runs++;
      if (r.status === 'skipped') continue;
      if (r.status !== 'passed') { f.fails++; failed++; c.fail++; } else { passed++; c.pass++; }
      f.lastStatus = r.status;
    }
    this.data.runs.push({ runId, at: now(), passed, failed });
    this.data.runs = this.data.runs.slice(-200);
  }

  /** Tests that both passed and failed against identical code. */
  intermittent(): { id: string; pass: number; fail: number }[] {
    const out: { id: string; pass: number; fail: number }[] = [];
    for (const [id, f] of Object.entries(this.data.flaky)) {
      for (const c of Object.values(f.byCode ?? {})) if (c.pass > 0 && c.fail > 0) { out.push({ id, ...c }); break; }
    }
    return out;
  }
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
