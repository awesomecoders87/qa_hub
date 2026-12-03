import fs from 'node:fs';
import path from 'node:path';
import { AGENT_HOME, CONFIG_TEMPLATE, loadConfig, stateDir } from './config.ts';
import { loadPolicy } from './policy.ts';
import { KnowledgeStore } from './knowledge.ts';
import { getProvider, modelFor, parseModel, BUILTIN_PROVIDERS, type Role } from './llm.ts';
import { alertDecision, alertDeploy, alertProposal, alertRun, alertsConfigured, sendAlert } from './alerts.ts';
import YAML from 'yaml';
import { runPlaywright } from './runner.ts';
import { planTests } from './agents/planner.ts';
import { fixFailure } from './arena.ts';
import { approve, listProposals, loadProposal, reject, renderProposal } from './proposals.ts';
import { deploy } from './deploy.ts';
import { audit, readAudit, verifyAudit } from './audit.ts';
import { writeReport } from './report.ts';
import { hubPushAll, hubSync, hubTest, hubWatch, pushProposals, pushRun } from './hub.ts';
import { collectFiles, failureSignature, log, readJson, sha, writeJson } from './util.ts';
import type { FailureRecord, RunSummary } from './types.ts';

const HELP = `qa — self-learning Playwright QA agent

  qa init                         create qa.config.yaml + qa/policy.yaml in the project
  qa ingest <spec.md>             add a functionality spec (the source of truth)
  qa plan [--feature name]        generate Playwright tests from specs + code
  qa run                          run the suite, record results, learn flakiness
  qa fix [--arena] [--test str]   triage failures and propose fixes (never applied)
  qa cycle [--arena]              run + fix in one go
  qa proposals                    list proposals and their status
  qa show <id>                    full proposal: triage, candidates, diffs, scores
  qa approve <id> --by <name> [--candidate B] [--comment ".."]
  qa reject  <id> --by <name> --reason ".."      (the reason becomes a learned guardrail)
  qa deploy  <id> --by <name>     apply the APPROVED patch on a branch, re-test, commit, deploy
  qa skills                       what the agent has learned
  qa report                       HTML dashboard of runs, arena comparisons and skills
  qa audit [--verify]             tamper-evident audit trail

  qa models                       models per role, providers, keys present, track record per model
  qa models set <role|all> <provider:model>   switch model (roles: default planner triage fixer judge)
  qa models fallback <m1> [m2..]  set the fallback chain
  qa models test [provider:model] check a model answers
  qa alerts test                  send a test message to Slack/Teams
  qa hub test                     check the connection to the QA Hub dashboard
  qa hub push                     send all existing runs and proposals to the QA Hub
  qa hub sync [--deploy]          apply approve / reject decisions made in the QA Hub (and deploy requests with --deploy)
       [--watch [seconds]]        keep checking (default every 60 s) until Ctrl+C

  Global: --project <dir> (default: current directory)
          --model <provider:model>  use this model for every role on this command only
  Env:    ANTHROPIC_API_KEY, QA_MODEL, QA_JUDGE_MODEL, QA_LLM=scripted (offline demo)`;

function parse(argv: string[]) {
  const pos: string[] = []; const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2); const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[k] = next; i++; } else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const codeFingerprint = (cfg: { root: string; sourceGlobs: string[]; testDir: string }) =>
  sha(collectFiles(cfg.root, [...cfg.sourceGlobs, `${cfg.testDir}/**`], Infinity).map((f) => f.file + '\0' + f.content).join('\0'), 16);

async function main() {
  const { pos, flags } = parse(process.argv.slice(2));
  const cmd = pos[0];
  const root = path.resolve(String(flags.project ?? process.cwd()));
  const str = (k: string) => (typeof flags[k] === 'string' ? (flags[k] as string) : undefined);

  if (!cmd || cmd === 'help' || flags.help) return log.info(HELP);
  if (str('model')) process.env.QA_MODEL_OVERRIDE = str('model');

  if (cmd === 'init') {
    const cfgFile = path.join(root, 'qa.config.yaml');
    if (!fs.existsSync(cfgFile)) fs.writeFileSync(cfgFile, CONFIG_TEMPLATE);
    fs.mkdirSync(path.join(root, 'qa', 'features'), { recursive: true });
    fs.mkdirSync(path.join(root, 'qa', 'tests'), { recursive: true });
    const pol = path.join(root, 'qa', 'policy.yaml');
    if (!fs.existsSync(pol)) fs.copyFileSync(path.join(AGENT_HOME, 'policies', 'default-policy.yaml'), pol);
    const gi = path.join(root, '.gitignore');
    const cur = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    if (!cur.includes('.qa-agent')) fs.appendFileSync(gi, '\n.qa-agent/\ntest-results/\n');
    audit(root, 'init', { root }, process.env.USER ?? 'user');
    return log.ok(`Initialised. Edit qa.config.yaml and qa/policy.yaml, then add specs to qa/features/.`);
  }

  const cfg = loadConfig(root);
  const policy = loadPolicy(root);
  const kb = new KnowledgeStore(root, policy);
  const lastRunFile = path.join(stateDir(root), 'last-run.json');

  const doRun = async (): Promise<RunSummary> => {
    log.step(`Running Playwright suite (${cfg.testDir})…`);
    const r = await runPlaywright(cfg);
    kb.recordRun(r.runId, r.results, codeFingerprint(cfg)); kb.save();
    writeJson(lastRunFile, r);
    audit(root, 'run', { runId: r.runId, passed: r.passed, failed: r.failed, setupError: r.setupError?.slice(0, 300) });
    for (const t of r.results) (t.status === 'passed' ? log.ok : t.status === 'skipped' ? log.warn : log.bad)(t.id);
    for (const line of await alertRun(cfg, r)) log.info('  alert ' + line);
    if (r.setupError) log.bad('Setup error: ' + r.setupError.slice(0, 800));
    log.info(`\n${r.passed} passed, ${r.failed} failed  (run ${r.runId})`);
    await pushRun(cfg, r, kb);
    return r;
  };

  const doFix = async (baseline: RunSummary) => {
    if (baseline.setupError && !baseline.results.length) {
      throw new Error('The test suite could not start, so there is nothing to triage yet. Fix this first:\n  ' + baseline.setupError.slice(0, 600) +
        (cfg.startCommand
          ? '\n  Check that startCommand starts your app and that baseURL in qa.config.yaml is the address it listens on.'
          : `\n  Check that ${cfg.baseURL} is reachable from this machine.`));
    }
    const mode = flags.arena ? 'arena' : 'single';
    let failing = baseline.results.filter((t) => t.status !== 'passed' && t.status !== 'skipped');
    if (str('test')) failing = failing.filter((t) => t.id.includes(str('test')!));
    if (!failing.length) return log.ok('No failing tests — nothing to fix.');
    const llm = getProvider(cfg);
    for (const t of failing) {
      const f: FailureRecord = { testId: t.id, title: t.title, file: t.file, line: t.line, error: t.error ?? t.status, signature: failureSignature(t.file, t.error ?? t.status) };
      const p = await fixFailure(cfg, policy, kb, llm, f, baseline, mode);
      for (const line of await alertProposal(cfg, p)) log.info('  alert ' + line);
      await pushProposals(cfg, [p]);
      const rec = p.recommended != null ? p.candidates[p.recommended] : undefined;
      log.info(`\n  Proposal ${p.id}: ${p.status}${rec ? ` — recommended ${rec.label} (${rec.agent}, score ${rec.score})` : ''}`);
      log.info(`  Review: qa show ${p.id}   Approve: qa approve ${p.id} --by <you>\n`);
    }
    log.info('Nothing has been changed in your code. All fixes are waiting for human approval.');
  };

  switch (cmd) {
    case 'ingest': {
      const src = pos[1]; if (!src) throw new Error('Usage: qa ingest <spec.md>');
      const dest = path.join(root, cfg.featuresDir, path.basename(src));
      fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.copyFileSync(path.resolve(src), dest);
      audit(root, 'spec.ingested', { file: path.relative(root, dest) }, process.env.USER ?? 'user');
      return log.ok(`Added spec ${path.relative(root, dest)}. Next: qa plan`);
    }
    case 'plan': {
      const files = await planTests(cfg, policy, kb, getProvider(cfg), str('feature'));
      audit(root, 'tests.generated', { files });
      return log.info(`\n${files.length} test file(s) written. Next: qa run`);
    }
    case 'run': { await doRun(); return; }
    case 'fix': return doFix(fs.existsSync(lastRunFile) ? readJson<RunSummary>(lastRunFile, null as unknown as RunSummary) : await doRun());
    case 'cycle': return doFix(await doRun());
    case 'proposals': {
      const ps = listProposals(root);
      if (!ps.length) return log.info('No proposals yet.');
      for (const p of ps) {
        const r = p.recommended != null ? p.candidates[p.recommended] : undefined;
        log.info(`${p.id}  ${p.status.padEnd(13)} ${p.triage.classification.padEnd(11)} ${p.mode.padEnd(6)} ${r ? `${r.label}:${r.agent} ${r.score}`.padEnd(22) : '—'.padEnd(22)} ${p.failure.testId}`);
      }
      return;
    }
    case 'show': {
      const p = loadProposal(root, pos[1]); if (!p) throw new Error('No such proposal');
      return log.info(renderProposal(p));
    }
    case 'approve': {
      const p = approve(root, policy, kb, pos[1], str('by')!, str('candidate'), str('comment'));
      const c = p.candidates[p.chosen!];
      log.ok(`${p.approvals.at(-1)!.by} approved candidate ${c.label} (${c.agent}). Status: ${p.status} (${p.approvals.length}/${policy.approval.min_approvals}).`);
      if (p.status === 'approved') log.info(`Deploy with: qa deploy ${p.id} --by <you>`);
      await alertDecision(cfg, p);
      await pushProposals(cfg, [p]);
      return;
    }
    case 'reject': {
      const p = reject(root, policy, kb, pos[1], str('by')!, str('reason')!);
      await alertDecision(cfg, p);
      await pushProposals(cfg, [p]);
      return log.ok(`Rejected ${p.id}. Learned guardrail from reviewer feedback: "${p.rejection!.reason}"`);
    }
    case 'deploy': {
      if (!str('by')) throw new Error('--by <name> is required');
      const p = loadProposal(root, pos[1]); if (!p) throw new Error('No such proposal');
      const out = await deploy(cfg, policy, p, str('by')!, readJson<RunSummary | undefined>(lastRunFile, undefined));
      (out.deploy?.ok ? log.ok : log.bad)(`Deploy ${out.status}:\n${out.deploy?.output}`);
      await alertDeploy(cfg, out);
      await pushProposals(cfg, [out]);
      if (!out.deploy?.ok) process.exitCode = 1;
      return;
    }
    case 'skills': {
      const all = kb.allSkills();
      log.info(`Skills (${all.length}):`);
      for (const s of all) log.info(`  [${s.status.padEnd(9)}] ${s.id} ${s.category.padEnd(9)} conf ${kb.confidence(s).toFixed(2)} ev ${s.evidence}  ${s.title}: ${s.text}`);
      log.info('\nStrategy track record:');
      for (const [k, v] of Object.entries(kb.data.strategies)) log.info(`  ${k.padEnd(11)} entries ${v.entries}  arena wins ${v.wins}  approved ${v.approvals}  rejected ${v.rejections}`);
      const flaky = kb.intermittent();
      log.info('\nFlaky tests (passed AND failed on identical code):' + (flaky.length ? '' : ' none'));
      for (const f of flaky) log.info(`  ${f.id}  ${f.fail} fail / ${f.pass} pass`);
      return;
    }
    case 'report': {
      const file = writeReport(root, cfg, kb, listProposals(root));
      return log.ok(`Report written to ${file}`);
    }
    case 'audit': {
      if (flags.verify) { const v = verifyAudit(root); return (v.ok ? log.ok : log.bad)(v.ok ? `Audit chain intact (${v.count} entries)` : `Audit chain BROKEN at entry ${v.brokenAt}`); }
      for (const e of readAudit(root)) log.info(`${e.ts}  ${e.actor.padEnd(10)} ${e.action.padEnd(24)} ${JSON.stringify(e.details).slice(0, 120)}`);
      return;
    }
    case 'models': return modelsCmd(cfg, kb, pos.slice(1));
    case 'hub': {
      if (pos[1] === 'test') return hubTest(cfg);
      if (pos[1] === 'push') return hubPushAll(cfg, kb);
      if (pos[1] === 'sync') {
        const lastRun = () => readJson<RunSummary | undefined>(lastRunFile, undefined);
        if (flags.watch !== undefined) return hubWatch(cfg, policy, kb, { deploy: !!flags.deploy, lastRun, seconds: Number(str('watch') ?? 60) || 60 });
        await hubSync(cfg, policy, kb, { deploy: !!flags.deploy, lastRun: lastRun() });
        return;
      }
      return log.info('Usage: qa hub test | qa hub push | qa hub sync [--deploy] [--watch [seconds]]');
    }
    case 'alerts': {
      if (pos[1] !== 'test') return log.info('Usage: qa alerts test');
      if (!alertsConfigured(cfg)) throw new Error('No webhook configured. Set SLACK_WEBHOOK_URL and/or TEAMS_WEBHOOK_URL (or the env names in qa.config.yaml → alerts).');
      const res = await sendAlert(cfg, { event: 'test', severity: 'info', title: `QA Agent connected — ${cfg.name}`, text: 'Test alert. You will be notified about: ' + cfg.alerts.events.join(', '), facts: [['Project', cfg.name], ['Default model', cfg.models.default]], command: 'qa proposals' }, true);
      return res.forEach((r) => (r.includes('FAILED') ? log.bad : log.ok)(r));
    }
    default: log.info(HELP);
  }
}

const ROLES: Role[] = ['planner', 'triage', 'fixer', 'judge'];

async function modelsCmd(cfg: ReturnType<typeof loadConfig>, kb: KnowledgeStore, args: string[]) {
  const cfgFile = path.join(cfg.root, 'qa.config.yaml');
  const edit = (fn: (doc: YAML.Document) => void) => {
    const doc = YAML.parseDocument(fs.readFileSync(cfgFile, 'utf8'));
    fn(doc);
    fs.writeFileSync(cfgFile, doc.toString());
  };
  const [sub, a, b] = args;

  if (sub === 'set') {
    if (!a || !b) throw new Error('Usage: qa models set <default|planner|triage|fixer|judge|all> <provider:model>');
    if (![...ROLES, 'default', 'all'].includes(a)) throw new Error(`Unknown role "${a}"`);
    const { provider } = parseModel(b);
    if (!cfg.providers[provider] && !BUILTIN_PROVIDERS[provider] && provider !== 'scripted') throw new Error(`Unknown provider "${provider}". Add it under "providers:" in qa.config.yaml`);
    edit((doc) => { for (const r of a === 'all' ? ['default', ...ROLES] : [a]) doc.setIn(['models', r], b); });
    audit(cfg.root, 'models.changed', { role: a, model: b }, process.env.USER ?? process.env.USERNAME ?? 'user');
    return log.ok(`${a} → ${b}`);
  }
  if (sub === 'fallback') {
    const list = args.slice(1);
    edit((doc) => doc.setIn(['models', 'fallback'], list));
    audit(cfg.root, 'models.changed', { fallback: list }, process.env.USER ?? process.env.USERNAME ?? 'user');
    return log.ok(`fallback → ${list.join(' → ') || '(none)'}`);
  }
  if (sub === 'test') {
    const model = a ?? modelFor(cfg, 'fixer');
    const t0 = Date.now();
    const out = await getProvider({ ...cfg, models: { ...cfg.models, fallback: [] } }).complete({ role: 'triage', model, system: 'You are a connectivity check.', prompt: 'Reply with exactly: {"ok":true}' });
    return log.ok(`${model} answered in ${Date.now() - t0} ms: ${out.trim().slice(0, 80)}`);
  }

  log.info('Models per role' + (process.env.QA_MODEL_OVERRIDE ? ` (overridden by --model ${process.env.QA_MODEL_OVERRIDE})` : '') + ':');
  for (const r of ROLES) log.info(`  ${r.padEnd(8)} ${modelFor(cfg, r)}${cfg.models[r] ? '' : r === 'judge' ? '' : '  (default)'}`);
  log.info(`  fallback ${cfg.models.fallback.join(' → ') || '(none)'}`);
  log.info('\nArena competitors:');
  for (const ag of cfg.arena.agents) log.info(`  ${ag.name.padEnd(12)} ${ag.strategy.padEnd(11)} ${process.env.QA_MODEL_OVERRIDE ?? ag.model ?? modelFor(cfg, 'fixer')}`);
  log.info('\nProviders:');
  const all = { ...BUILTIN_PROVIDERS, ...cfg.providers };
  for (const [name, p] of Object.entries(all)) {
    const key = p.apiKeyEnv ? (process.env[p.apiKeyEnv] ? `${p.apiKeyEnv} ✓` : `${p.apiKeyEnv} not set`) : 'no key needed';
    log.info(`  ${name.padEnd(10)} ${p.type.padEnd(18)} ${(p.baseURL ?? 'api.anthropic.com').padEnd(32)} ${key}`);
  }
  const stats = Object.entries(kb.data.models ?? {});
  log.info('\nTrack record per model:' + (stats.length ? '' : ' none yet'));
  for (const [m, v] of stats) log.info(`  ${m.padEnd(34)} entries ${v.entries}  arena wins ${v.wins}  approved ${v.approvals}  rejected ${v.rejections}`);
}

main().catch((e) => { log.bad((e as Error).message); process.exitCode = 1; });
