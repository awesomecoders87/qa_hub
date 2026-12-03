import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export const sha = (s: string, n = 64) => crypto.createHash('sha256').update(s).digest('hex').slice(0, n);
export const now = () => new Date().toISOString();
export const shortId = () => new Date().toISOString().replace(/[-:T]/g, '').slice(2, 12) + '-' + crypto.randomBytes(2).toString('hex');
export const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
export const toPosix = (p: string) => p.split(path.sep).join('/');

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return fallback; }
}
export function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

/** Minimal glob → RegExp supporting **, * and ?. Paths are posix, relative. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += '(?:' + glob.slice(i + 1, end).split(',').map((p) => p.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')';
      i = end;
    } else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}
export const matchesAny = (rel: string, globs: string[]) => globs.some((g) => globToRegExp(g).test(rel));

const SKIP_DIRS = new Set(['node_modules', '.git', '.qa-agent', 'test-results', 'playwright-report', 'dist', 'build']);
export function walk(root: string, dir = root, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(root, full, out);
    else out.push(toPosix(path.relative(root, full)));
  }
  return out;
}

/** Collect files matching globs, capped by total characters so prompts stay bounded. */
export function collectFiles(root: string, globs: string[], maxChars = 60_000): { file: string; content: string }[] {
  const files = walk(root).filter((f) => matchesAny(f, globs)).sort();
  const out: { file: string; content: string }[] = [];
  let total = 0;
  for (const file of files) {
    const content = fs.readFileSync(path.join(root, file), 'utf8');
    if (total + content.length > maxChars) { out.push({ file, content: '/* omitted: context budget reached */' }); continue; }
    total += content.length;
    out.push({ file, content });
  }
  return out;
}
export const fence = (files: { file: string; content: string }[]) =>
  files.map((f) => `--- FILE: ${f.file}\n${f.content}`).join('\n\n');

export interface ExecResult { code: number; stdout: string; stderr: string }
export function exec(cmd: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; shell?: boolean }): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, shell: opts.shell ?? false });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const t = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : null;
    child.on('close', (code) => { if (t) clearTimeout(t); resolve({ code: code ?? 1, stdout, stderr }); });
    child.on('error', (err) => { if (t) clearTimeout(t); resolve({ code: 1, stdout, stderr: stderr + String(err) }); });
  });
}

/** Normalise an error into a stable signature so recurring failures are recognised. */
export function failureSignature(file: string, error: string): string {
  const first = stripAnsi(error).split('\n').find((l) => l.trim()) ?? '';
  const norm = first.replace(/\d+(\.\d+)?/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 200);
  return sha(path.basename(file) + '|' + norm, 12);
}

export const log = {
  info: (m: string) => console.log(m),
  step: (m: string) => console.log(`\x1b[36m▸\x1b[0m ${m}`),
  ok: (m: string) => console.log(`\x1b[32m✔\x1b[0m ${m}`),
  warn: (m: string) => console.log(`\x1b[33m!\x1b[0m ${m}`),
  bad: (m: string) => console.log(`\x1b[31m✘\x1b[0m ${m}`),
};
