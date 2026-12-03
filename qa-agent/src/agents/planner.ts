import fs from 'node:fs';
import path from 'node:path';
import { completeJson, modelFor, type LlmProvider } from '../llm.ts';
import { checkGeneratedTest, conductBlock, type Policy } from '../policy.ts';
import type { KnowledgeStore } from '../knowledge.ts';
import { collectFiles, fence, log } from '../util.ts';
import type { QaConfig } from '../types.ts';

interface PlanOut { tests: { file: string; content: string; covers: string[] }[]; gaps?: string[] }

const SYSTEM = (policy: Policy, skills: string) => `You are a senior QA automation engineer writing Playwright Test (TypeScript) suites.
Write tests ONLY from the functionality spec — the spec is the source of truth, not the current code behaviour.
Best practices you must follow:
- import { test, expect } from '@playwright/test'; use baseURL-relative page.goto('/...').
- Prefer user-facing locators: getByRole, getByLabel, getByText, getByTestId. Avoid CSS/XPath chains.
- Use web-first assertions (await expect(locator).toHaveText(...)); never waitForTimeout.
- One behaviour per test, descriptive titles that quote the spec rule; tests independent of each other.
- Cover happy paths, boundaries and error states named in the spec. Tag each test title with the spec rule id if present, e.g. "[CART-3] ...".
- Never use test.only / test.skip / test.fixme.
${conductBlock(policy)}
${skills}
Reply with ONLY JSON: {"tests":[{"file":"<name>.spec.ts","content":"<full file>","covers":["<rule ids>"]}],"gaps":["<spec rules you could not test and why>"]}`;

export async function planTests(cfg: QaConfig, policy: Policy, kb: KnowledgeStore, llm: LlmProvider, only?: string) {
  const featuresDir = path.join(cfg.root, cfg.featuresDir);
  const specs = fs.existsSync(featuresDir)
    ? fs.readdirSync(featuresDir).filter((f) => f.endsWith('.md') && (!only || f.includes(only)))
    : [];
  if (!specs.length) throw new Error(`No functionality specs found in ${cfg.featuresDir}. Add Markdown specs or run "qa ingest <file>".`);

  const source = fence(collectFiles(cfg.root, cfg.sourceGlobs));
  const skills = kb.skillsBlock(['testing', 'guardrail']).text;
  const written: string[] = [];

  for (const spec of specs) {
    const feature = path.basename(spec, '.md');
    log.step(`Planning tests for feature "${feature}"`);
    const out = await completeJson<PlanOut>(llm, {
      role: 'planner',
      model: modelFor(cfg, 'planner'),
      system: SYSTEM(policy, skills),
      prompt: `FUNCTIONALITY SPEC (${spec}):\n${fs.readFileSync(path.join(featuresDir, spec), 'utf8')}\n\nAPPLICATION SOURCE (for locators/routes only — do not copy its behaviour as expected results):\n${source}`,
      meta: { feature },
    });
    for (const t of out.tests ?? []) {
      const name = path.basename(t.file).replace(/\.spec\.[jt]s$/, '') + '.spec.ts';
      const rel = `${cfg.testDir}/generated/${feature}/${name}`;
      const violations = checkGeneratedTest(policy, rel, t.content);
      if (violations.length) { log.bad(`Rejected generated ${rel}:\n   ${violations.join('\n   ')}`); continue; }
      const abs = path.join(cfg.root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, t.content);
      written.push(rel);
      log.ok(`Wrote ${rel} (covers: ${(t.covers ?? []).join(', ') || 'n/a'})`);
    }
    for (const g of out.gaps ?? []) log.warn(`Coverage gap: ${g}`);
  }
  return written;
}
