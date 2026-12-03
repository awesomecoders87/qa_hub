import fs from 'node:fs';
import path from 'node:path';
import { exec, shortId, stripAnsi, now, toPosix } from './util.ts';
import { ensurePlaywright, playwrightNodeModules } from './workspace.ts';
import type { QaConfig, RunSummary, TestResult } from './types.ts';

interface RunOpts { root?: string; file?: string; title?: string; runId?: string }

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Run Playwright against the project (or a sandbox copy) and return normalised results. */
export async function runPlaywright(cfg: QaConfig, opts: RunOpts = {}): Promise<RunSummary> {
  const root = opts.root ?? cfg.root;
  ensurePlaywright(root);
  const runId = opts.runId ?? shortId();
  const runDir = path.join(root, '.qa-agent', 'runs', runId);
  fs.mkdirSync(runDir, { recursive: true });
  const report = path.join(runDir, 'report.json');

  const config = {
    testDir: path.join(root, cfg.testDir),
    timeout: cfg.testTimeoutMs,
    retries: 0,
    workers: 1,
    outputDir: path.join(runDir, 'artifacts'),
    reporter: [['json', { outputFile: report }]],
    use: {
      baseURL: cfg.baseURL,
      headless: true,
      trace: 'retain-on-failure',
      screenshot: 'only-on-failure',
      ...(cfg.browserChannel ? { channel: cfg.browserChannel } : {}),
    },
    // No startCommand: baseURL is a site that is already running (staging/live), so test it as-is.
    ...(cfg.startCommand ? { webServer: { command: cfg.startCommand, url: cfg.baseURL, cwd: root, reuseExistingServer: false, timeout: 30_000 } } : {}),
  };
  const configFile = path.join(runDir, 'pw.config.mjs');
  fs.writeFileSync(configFile, `export default ${JSON.stringify(config, null, 2)};\n`);

  const cli = path.join(playwrightNodeModules(root), '@playwright', 'test', 'cli.js');
  const args = [cli, 'test', '-c', configFile];
  if (opts.file) args.push(escapeRe(opts.file));
  if (opts.title) args.push('-g', escapeRe(opts.title));

  const r = await exec(process.execPath, args, { cwd: root, timeoutMs: 10 * 60_000 });
  const parsed = parseReport(root, config.testDir, report);
  const results = parsed.results;
  const setupError = parsed.setupError ?? (parsed.found ? undefined : stripAnsi(r.stderr || r.stdout).slice(-4000) || 'Playwright produced no report');

  return {
    runId, startedAt: now(), results, setupError, exitCode: r.code,
    passed: results.filter((x) => x.status === 'passed').length,
    failed: results.filter((x) => x.status !== 'passed' && x.status !== 'skipped').length,
  };
}

/** Read a Playwright JSON report into normalised results. */
export function parseReport(root: string, testDir: string, report: string): { found: boolean; results: TestResult[]; setupError?: string } {
  const results: TestResult[] = [];
  let setupError: string | undefined;
  const config = { testDir };
  if (fs.existsSync(report)) {
    const json = JSON.parse(fs.readFileSync(report, 'utf8'));
    const visit = (suite: any, titles: string[]) => {
      for (const spec of suite.specs ?? []) {
        for (const t of spec.tests ?? []) {
          const last = t.results?.[t.results.length - 1];
          const file = toPosix(path.relative(root, path.join(config.testDir, spec.file)));
          const title = [...titles, spec.title].join(' › ');
          results.push({
            id: `${file} › ${title}`,
            title: spec.title,
            file,
            line: spec.line,
            status: t.status === 'skipped' ? 'skipped' : (last?.status ?? 'failed'),
            error: last?.error ? stripAnsi(last.error.message ?? '') + (last.error.stack ? '\n' + stripAnsi(last.error.stack).split('\n').slice(0, 6).join('\n') : '') : undefined,
            durationMs: last?.duration ?? 0,
          });
        }
      }
      for (const child of suite.suites ?? []) visit(child, child.title && !child.file?.endsWith(child.title) ? [...titles, child.title] : titles);
    };
    for (const s of json.suites ?? []) visit(s, []);
    if (json.errors?.length) setupError = json.errors.map((e: any) => stripAnsi(e.message ?? '')).join('\n');
    return { found: true, results, setupError };
  }
  return { found: false, results };
}
