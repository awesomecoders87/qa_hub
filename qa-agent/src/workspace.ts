import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createTwoFilesPatch } from 'diff';
import { sha } from './util.ts';
import type { FileEdit } from './types.ts';

export interface AppliedFiles { files: Map<string, { before: string; after: string; isNew: boolean }>; diff: string; diffHash: string }

/**
 * Compute the result of applying search/replace edits WITHOUT writing anything.
 * Each `find` must occur exactly once — this prevents ambiguous or stale patches.
 */
export function planEdits(root: string, edits: FileEdit[]): AppliedFiles {
  const files = new Map<string, { before: string; after: string; isNew: boolean }>();
  for (const e of edits) {
    const rel = e.file.replace(/^\.?\//, '');
    const abs = path.join(root, rel);
    const exists = fs.existsSync(abs);
    const entry = files.get(rel) ?? { before: exists ? fs.readFileSync(abs, 'utf8') : '', after: '', isNew: !exists };
    if (!files.has(rel)) entry.after = entry.before;
    if (e.find === '') {
      if (exists) throw new Error(`${rel}: empty "find" is only allowed for new files`);
      entry.after = e.replace;
    } else {
      // Windows checkouts often use CRLF; agents write LF. Match in the file's own line-ending style.
      const crlf = entry.after.includes('\r\n');
      const find = crlf ? e.find.replace(/\r?\n/g, '\r\n') : e.find;
      const replace = crlf ? e.replace.replace(/\r?\n/g, '\r\n') : e.replace;
      const n = entry.after.split(find).length - 1;
      if (n !== 1) throw new Error(`${rel}: "find" text matched ${n} times (must match exactly once)`);
      entry.after = entry.after.replace(find, () => replace);
    }
    files.set(rel, entry);
  }
  const diff = [...files].map(([f, { before, after }]) => createTwoFilesPatch('a/' + f, 'b/' + f, before, after, '', '', { context: 3 })).join('\n');
  return { files, diff, diffHash: sha(diff) };
}

export function writeEdits(root: string, planned: AppliedFiles) {
  for (const [rel, { after }] of planned.files) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, after);
  }
}

/** Directory holding the @playwright/test that the project's tests import. */
export function playwrightNodeModules(root: string): string {
  const req = createRequire(path.join(root, 'noop.js'));
  let pkg: string;
  try { pkg = req.resolve('@playwright/test/package.json'); }
  catch { pkg = createRequire(import.meta.url).resolve('@playwright/test/package.json'); }
  return path.resolve(path.dirname(pkg), '..', '..');
}

/**
 * Tests must import the same @playwright/test the runner uses. If the project has no
 * node_modules at all, link the agent's (node_modules is never committed). Otherwise ask the
 * user to install it, rather than altering their dependency tree.
 */
export function ensurePlaywright(root: string) {
  try { createRequire(path.join(root, 'noop.js')).resolve('@playwright/test/package.json'); return; } catch { /* not resolvable */ }
  const nm = path.join(root, 'node_modules');
  if (fs.existsSync(nm)) throw new Error(`@playwright/test is not installed in ${root}. Run: npm i -D @playwright/test`);
  fs.symlinkSync(playwrightNodeModules(root), nm, 'junction');
}

const SKIP = new Set(['node_modules', '.git', '.qa-agent', 'test-results', 'playwright-report']);

/** Isolated copy of the project for verifying a candidate fix. Never touches the real tree. */
export function createSandbox(root: string, tag: string): { dir: string; dispose: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `qa-sbx-${tag}-`));
  fs.cpSync(root, dir, { recursive: true, filter: (src) => !SKIP.has(path.basename(src)) || src === root });
  fs.symlinkSync(playwrightNodeModules(root), path.join(dir, 'node_modules'), 'junction');
  return { dir, dispose: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
