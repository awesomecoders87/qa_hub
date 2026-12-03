import { audit } from './audit.ts';
import { assertDeployable, saveProposal } from './proposals.ts';
import { runPlaywright } from './runner.ts';
import { writeEdits } from './workspace.ts';
import type { Policy } from './policy.ts';
import { exec, log, now } from './util.ts';
import type { Proposal, QaConfig, RunSummary } from './types.ts';

const git = (cwd: string, ...args: string[]) => exec('git', args, { cwd });

/**
 * Deploy an APPROVED proposal:
 *   gate checks → new branch → apply exact approved patch → full suite must be green →
 *   traceable commit → optional deployCommand → return to the original branch.
 * Any failure rolls the working tree back and marks the proposal deploy_failed.
 */
export async function deploy(cfg: QaConfig, policy: Policy, p: Proposal, by: string, baseline?: RunSummary): Promise<Proposal> {
  const root = cfg.root;
  const { candidate, planned } = assertDeployable(root, policy, p);
  const out: string[] = [];

  if (policy.deploy.require_git_repo && (await git(root, 'rev-parse', '--is-inside-work-tree')).code !== 0)
    throw new Error('Project is not a git repository (policy deploy.require_git_repo)');
  const status = await git(root, 'status', '--porcelain', '--untracked-files=no');
  if (policy.deploy.require_clean_worktree && status.stdout.trim()) throw new Error('Working tree has uncommitted changes (policy deploy.require_clean_worktree)');

  const original = (await git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).stdout.trim();
  const branch = policy.deploy.allow_direct_to_main ? original : policy.deploy.branch_prefix + p.id;
  if (branch !== original) {
    const r = await git(root, 'checkout', '-b', branch);
    if (r.code !== 0) throw new Error('git checkout failed: ' + r.stderr);
  }

  const rollback = async () => {
    // Only restore the files this patch touched — never discard anyone else's work.
    await git(root, 'reset', '-q', '--', ...planned.files.keys());
    await git(root, 'checkout', '--', ...planned.files.keys());
    if (branch !== original) { await git(root, 'checkout', original); await git(root, 'branch', '-D', branch); }
  };

  try {
    writeEdits(root, planned);
    log.step('Running the full suite on the patched code…');
    const run = await runPlaywright(cfg);
    out.push(`suite: ${run.passed} passed, ${run.failed} failed`);
    if (run.setupError) throw new Error('Suite could not run: ' + run.setupError.slice(0, 300));
    const target = run.results.find((r) => r.id === p.failure.testId);
    if (!target || target.status !== 'passed') throw new Error(`The test this fix targets is not passing on the deploy branch (${p.failure.testId})`);
    if (policy.deploy.suite_gate === 'all_green' && run.failed > 0) throw new Error(`suite_gate=all_green but ${run.failed} test(s) fail`);
    const passedBefore = new Set((baseline?.results ?? []).filter((r) => r.status === 'passed').map((r) => r.id));
    const regressions = run.results.filter((r) => passedBefore.has(r.id) && r.status !== 'passed').map((r) => r.id);
    if (regressions.length) throw new Error('Regressions vs last run: ' + regressions.join('; '));
    out.push(`gate (${policy.deploy.suite_gate}): target passes, no regressions`);
    await git(root, 'add', ...planned.files.keys());
    const msg = `fix(qa-agent): ${candidate.summary}\n\nRoot cause: ${candidate.rootCause}\nFailing test: ${p.failure.testId}\nProposal: ${p.id} (candidate ${candidate.label}, ${candidate.agent}/${candidate.strategy})\nDiff-SHA256: ${p.approvedDiffHash}\n` +
      p.approvals.map((a) => `Approved-by: ${a.by} <${a.at}>`).join('\n') + `\nDeployed-by: ${by}`;
    const c = await git(root, '-c', 'user.name=qa-agent', '-c', 'user.email=qa-agent@localhost', 'commit', '-m', msg);
    if (c.code !== 0) throw new Error('git commit failed: ' + c.stderr + c.stdout);
    const sha = (await git(root, 'rev-parse', '--short', 'HEAD')).stdout.trim();
    out.push(`committed ${sha} on ${branch}`);

    if (cfg.deployCommand && policy.deploy.run_deploy_command) {
      log.step(`Running deploy command: ${cfg.deployCommand}`);
      const d = await exec(cfg.deployCommand, [], { cwd: root, shell: true, env: { QA_BRANCH: branch, QA_PROPOSAL: p.id, QA_COMMIT: sha }, timeoutMs: 30 * 60_000 });
      out.push(d.stdout.trim(), d.stderr.trim());
      if (d.code !== 0) throw new Error(`deployCommand exited ${d.code}`);
    } else out.push('no deployCommand configured — branch is ready for a pull request');

    if (branch !== original) await git(root, 'checkout', original);
    p.status = 'deployed';
    p.deploy = { at: now(), by, branch, commit: sha, output: out.filter(Boolean).join('\n'), ok: true };
    audit(root, 'proposal.deployed', { id: p.id, branch, commit: sha, diffHash: p.approvedDiffHash }, by);
  } catch (e) {
    await rollback();
    p.status = 'deploy_failed';
    p.deploy = { at: now(), by, branch, output: [...out, (e as Error).message].join('\n'), ok: false };
    audit(root, 'proposal.deploy_failed', { id: p.id, error: (e as Error).message }, by);
  }
  saveProposal(root, p);
  return p;
}
