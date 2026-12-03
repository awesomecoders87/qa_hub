import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { AGENT_HOME } from './config.ts';
import { matchesAny } from './util.ts';
import type { FailureClass, FileEdit, PolicyResult } from './types.ts';

export interface Policy {
  version: number;
  scope: { editable_paths: string[]; test_paths: string[]; forbidden_paths: string[] };
  change_limits: { max_files_per_patch: number; max_changed_lines: number; allow_new_files: boolean; allow_new_dependencies: boolean };
  test_integrity: { allow_skipping_tests: boolean; allow_deleting_tests: boolean; allow_fewer_assertions: boolean };
  content_rules: { forbidden_patterns: { pattern: string; reason: string }[] };
  approval: { required: boolean; min_approvals: number; forbidden_approvers: string[]; expire_hours: number; allow_approving_disqualified: boolean };
  deploy: { require_git_repo: boolean; require_clean_worktree: boolean; suite_gate: 'no_regressions' | 'all_green'; branch_prefix: string; allow_direct_to_main: boolean; run_deploy_command: boolean };
  learning: { promote_after_evidence: number; retire_below_confidence: number; learn_from_rejections: boolean; max_skills_in_prompt: number };
  agent_conduct: string[];
  source: string;
}

export function loadPolicy(root: string): Policy {
  const projectPolicy = path.join(root, 'qa', 'policy.yaml');
  const file = fs.existsSync(projectPolicy) ? projectPolicy : path.join(AGENT_HOME, 'policies', 'default-policy.yaml');
  const p = YAML.parse(fs.readFileSync(file, 'utf8')) as Policy;
  p.source = file;
  return p;
}

export function conductBlock(p: Policy): string {
  return 'NON-NEGOTIABLE OPERATING POLICY:\n' + p.agent_conduct.map((r, i) => `${i + 1}. ${r}`).join('\n') +
    `\nYou may edit app code only under: ${p.scope.editable_paths.join(', ')}.` +
    `\nYou may edit tests only under: ${p.scope.test_paths.join(', ')}.` +
    `\nHard limits: at most ${p.change_limits.max_files_per_patch} files and ${p.change_limits.max_changed_lines} changed lines.`;
}

const SKIP_RE = /\b(test|it|describe)\s*\.\s*(skip|only|fixme|fail)\s*\(/;
const EXPECT_RE = /\bexpect\s*\(/g;

function addedRemoved(before: string, after: string) {
  // Line-multiset diff: good enough for counting and for scanning added content.
  const a = before.split('\n'), b = after.split('\n');
  const count = (xs: string[]) => xs.reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = count(a), cb = count(b);
  const added: string[] = [], removed: string[] = [];
  for (const [l, n] of cb) for (let i = 0; i < n - (ca.get(l) ?? 0); i++) added.push(l);
  for (const [l, n] of ca) for (let i = 0; i < n - (cb.get(l) ?? 0); i++) removed.push(l);
  return { added, removed };
}

function scanContent(p: Policy, lines: string[], where: string, violations: string[]) {
  for (const rule of p.content_rules.forbidden_patterns) {
    const re = new RegExp(rule.pattern, 'i');
    const hit = lines.find((l) => re.test(l));
    if (hit) violations.push(`${where}: ${rule.reason} → "${hit.trim().slice(0, 80)}"`);
  }
}

/**
 * Check a set of edits against the policy. `kind` decides which scope applies:
 * app fixes may only touch editable_paths, test fixes only test_paths.
 * `files` maps path → {before, after} content (before = '' for a new file).
 */
export function checkPatch(
  p: Policy,
  kind: FailureClass,
  edits: FileEdit[],
  files: Map<string, { before: string; after: string; isNew: boolean }>,
): PolicyResult {
  const violations: string[] = [];
  const warnings: string[] = [];
  let added = 0, removed = 0;

  if (edits.length === 0) violations.push('patch is empty');
  if (kind === 'flaky' || kind === 'environment') violations.push(`no code patch may be proposed for a "${kind}" failure`);

  const scope = kind === 'test_bug' ? p.scope.test_paths : p.scope.editable_paths;
  for (const [file, { before, after, isNew }] of files) {
    if (file.includes('..') || path.isAbsolute(file)) { violations.push(`${file}: path escapes the project`); continue; }
    if (matchesAny(file, p.scope.forbidden_paths)) violations.push(`${file}: forbidden path`);
    else if (!matchesAny(file, scope)) violations.push(`${file}: outside allowed scope for a ${kind} fix (${scope.join(', ')})`);
    if (isNew && !p.change_limits.allow_new_files) violations.push(`${file}: creating new files is not allowed`);
    if (/package\.json$/.test(file) && !p.change_limits.allow_new_dependencies) violations.push(`${file}: dependency changes are not allowed`);

    const d = addedRemoved(before, after);
    added += d.added.length; removed += d.removed.length;
    scanContent(p, d.added, file, violations);

    const isTest = matchesAny(file, p.scope.test_paths) || /\.(spec|test)\.[jt]sx?$/.test(file);
    if (isTest) {
      if (!p.test_integrity.allow_skipping_tests && d.added.some((l) => SKIP_RE.test(l))) violations.push(`${file}: adds skip/only/fixme/fail`);
      const exp = (xs: string[]) => xs.reduce((n, l) => n + (l.match(EXPECT_RE)?.length ?? 0), 0);
      if (!p.test_integrity.allow_fewer_assertions && exp(d.removed) > exp(d.added)) violations.push(`${file}: removes assertions (test weakening)`);
      const tests = (s: string) => (s.match(/\btest\s*\(/g) ?? []).length;
      if (!p.test_integrity.allow_deleting_tests && tests(after) < tests(before)) violations.push(`${file}: deletes tests`);
      if (d.added.some((l) => /waitForTimeout\s*\(/.test(l))) warnings.push(`${file}: adds a hard wait (waitForTimeout) — prefer web-first assertions`);
    }
  }

  if (files.size > p.change_limits.max_files_per_patch) violations.push(`touches ${files.size} files (limit ${p.change_limits.max_files_per_patch})`);
  if (added + removed > p.change_limits.max_changed_lines) violations.push(`changes ${added + removed} lines (limit ${p.change_limits.max_changed_lines})`);

  return { passed: violations.length === 0, violations, warnings, stats: { files: files.size, added, removed } };
}

/** Policy check for freshly generated test files. */
export function checkGeneratedTest(p: Policy, rel: string, content: string): string[] {
  const v: string[] = [];
  if (!matchesAny(rel, p.scope.test_paths)) v.push(`${rel}: generated test outside test_paths`);
  if (matchesAny(rel, p.scope.forbidden_paths)) v.push(`${rel}: forbidden path`);
  const lines = content.split('\n');
  if (!p.test_integrity.allow_skipping_tests && lines.some((l) => SKIP_RE.test(l))) v.push(`${rel}: uses skip/only/fixme`);
  if (!/@playwright\/test/.test(content)) v.push(`${rel}: does not import @playwright/test`);
  if (/page\.goto\(\s*['"`]https?:\/\//.test(content)) v.push(`${rel}: navigates to an absolute external URL (use baseURL-relative paths)`);
  scanContent(p, lines, rel, v);
  return v;
}
