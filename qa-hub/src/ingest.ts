/**
 * Ingest API used by the QA agent in each project (Authorization: Bearer <project token>).
 *   POST /api/v1/runs        one test run with all its results
 *   POST /api/v1/proposals   AI fix proposals (created or updated) + the approval policy
 *   GET  /api/v1/decisions   approve / reject / deploy decisions made in the browser, waiting for the agent
 *   POST /api/v1/decisions/:id/result   the agent reports what happened when it applied one
 * Re-sending the same run or proposal is safe: it replaces the earlier copy.
 */
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Db } from './db/index.ts';
import { newId, now, sha256 } from './auth.ts';

type Ctx = { Variables: { project: { id: string; slug: string } } };

const STATUSES = new Set(['passed', 'failed', 'skipped', 'timedOut', 'interrupted']);
const clip = (s: unknown, n: number) => (typeof s === 'string' ? s.slice(0, n) : null);
const int = (v: unknown, d = 0) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);
const iso = (v: unknown) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : now());

export function ingestApi(db: Db) {
  const api = new Hono<Ctx>();
  api.use('*', bodyLimit({ maxSize: 10 * 1024 * 1024, onError: (c) => c.json({ error: 'Payload too large (max 10 MB)' }, 413) }));

  api.use('*', async (c, next) => {
    const token = c.req.header('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    const project = token && (await db.get<{ id: string; slug: string }>('SELECT id, slug FROM projects WHERE token_hash = ?', [sha256(token)]));
    if (!project) return c.json({ error: 'Invalid or missing project token' }, 401);
    c.set('project', project);
    await db.run('UPDATE projects SET agent_seen_at = ? WHERE id = ?', [now(), project.id]);
    await next();
  });

  api.get('/whoami', (c) => c.json({ project: c.get('project').slug }));

  api.post('/runs', async (c) => {
    const project = c.get('project');
    const body = await c.req.json().catch(() => null);
    const run = body?.run;
    if (!run || typeof run.runId !== 'string' || !Array.isArray(run.results)) return c.json({ error: 'Expected { run: { runId, startedAt, results: [...] } }' }, 400);
    if (run.results.length > 5000) return c.json({ error: 'Too many results in one run (max 5000)' }, 400);
    const flaky = new Set<string>(Array.isArray(body.flakyTests) ? body.flakyTests.filter((x: unknown) => typeof x === 'string') : []);

    const results = run.results.map((r: any) => ({
      test_id: clip(r.id, 1000) ?? 'unknown',
      title: clip(r.title, 500) ?? '',
      file: clip(r.file, 500) ?? '',
      line: int(r.line),
      status: STATUSES.has(r.status) ? r.status : 'failed',
      duration_ms: int(r.durationMs),
      error: clip(r.error, 8000),
      signature: clip(r.signature, 64),
    }));
    const passed = results.filter((r: any) => r.status === 'passed').length;
    const skipped = results.filter((r: any) => r.status === 'skipped').length;
    const failed = results.length - passed - skipped;
    const setupError = clip(run.setupError, 8000);
    const status = setupError && !results.length ? 'error' : failed ? 'failed' : 'passed';
    const startedAt = iso(run.startedAt);

    const outcome = await db.tx(async (t) => {
      const existing = await t.get<{ id: string }>('SELECT id FROM runs WHERE project_id = ? AND agent_run_id = ?', [project.id, run.runId]);
      const runId = existing?.id ?? newId();
      if (existing) await t.run('DELETE FROM test_results WHERE run_id = ?', [runId]);
      const values: (string | number | null)[] = [project.id, startedAt, now(), results.length, passed, failed, skipped,
        results.filter((r: any) => flaky.has(r.test_id)).length,
        results.reduce((a: number, r: any) => a + r.duration_ms, 0), status, setupError, clip(body.project?.baseURL, 500)];
      if (existing) {
        await t.run(`UPDATE runs SET project_id=?, started_at=?, received_at=?, total=?, passed=?, failed=?, skipped=?, flaky=?, duration_ms=?, status=?, setup_error=?, base_url=? WHERE id=?`, [...values, runId]);
      } else {
        await t.run(`INSERT INTO runs (project_id, started_at, received_at, total, passed, failed, skipped, flaky, duration_ms, status, setup_error, base_url, id, agent_run_id)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...values, runId, run.runId]);
      }
      for (const r of results) {
        await t.run(`INSERT INTO test_results (id, run_id, project_id, test_id, title, file, line, status, duration_ms, error, signature, is_flaky)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [newId(), runId, project.id, r.test_id, r.title, r.file, r.line, r.status, r.duration_ms, r.error, r.signature, flaky.has(r.test_id) ? 1 : 0]);
      }
      // Issues only move forward on a run we haven't seen, so re-sending a run never double-counts.
      const changes = existing ? { opened: 0, reopened: 0, resolved: 0 } : await updateIssues(t, project.id, startedAt, results);
      return { runId, existed: !!existing, ...changes };
    });

    await logActivity(db, project.id, 'qa-agent', outcome.existed ? 'run.updated' : 'run.received',
      { runId: run.runId, passed, failed, skipped, opened: outcome.opened, reopened: outcome.reopened, resolved: outcome.resolved });
    return c.json({ ok: true, id: outcome.runId, url: `/p/${project.slug}/runs/${outcome.runId}`, passed, failed, skipped, issues: { opened: outcome.opened, reopened: outcome.reopened, resolved: outcome.resolved } });
  });

  api.post('/proposals', async (c) => {
    const project = c.get('project');
    const body = await c.req.json().catch(() => null);
    const list = Array.isArray(body?.proposals) ? body.proposals : null;
    if (!list) return c.json({ error: 'Expected { proposals: [...] }' }, 400);
    await savePolicy(db, project.id, body.policy);
    let saved = 0;
    for (const p of list.slice(0, 500)) if (await saveProposal(db, project.id, p)) saved++;
    if (saved) await logActivity(db, project.id, 'qa-agent', 'proposals.received', { count: saved });
    return c.json({ ok: true, saved });
  });

  // ── Decisions made in the browser, picked up by the agent (`qa hub sync`) ──
  api.get('/decisions', async (c) => {
    const rows = await db.all<any>(
      `SELECT id, proposal_id, kind, candidate_label, diff_hash, comment, decided_by_email, decided_by_name, created_at
       FROM decisions WHERE project_id = ? AND status = 'queued' ORDER BY created_at`, [c.get('project').id]);
    return c.json({ decisions: rows });
  });

  api.post('/decisions/:id/result', async (c) => {
    const project = c.get('project');
    const body = await c.req.json().catch(() => null);
    if (typeof body?.ok !== 'boolean') return c.json({ error: 'Expected { ok: boolean, message?: string, proposal?: {...} }' }, 400);
    const d = await db.get<{ id: string; kind: string; proposal_id: string; decided_by_email: string }>(
      "SELECT id, kind, proposal_id, decided_by_email FROM decisions WHERE id = ? AND project_id = ? AND status = 'queued'", [c.req.param('id'), project.id]);
    if (!d) return c.json({ error: 'No such queued decision' }, 404);
    await db.run('UPDATE decisions SET status = ?, result = ?, applied_at = ? WHERE id = ?', [body.ok ? 'applied' : 'failed', clip(body.message, 4000), now(), d.id]);
    if (body.proposal?.id === d.proposal_id) await saveProposal(db, project.id, body.proposal);
    await savePolicy(db, project.id, body.policy);
    await logActivity(db, project.id, 'qa-agent', body.ok ? `decision.applied` : `decision.failed`,
      { proposal: d.proposal_id, kind: d.kind, by: d.decided_by_email, message: clip(body.message, 300) });
    return c.json({ ok: true });
  });

  return api;
}

/** The agent's approval policy (qa/policy.yaml), so the browser enforces the same rules. */
async function savePolicy(db: Db, projectId: string, policy: any) {
  if (!policy || typeof policy !== 'object') return;
  await db.run('UPDATE projects SET min_approvals = ?, approval_expire_hours = ?, allow_approving_disqualified = ? WHERE id = ?',
    [Math.max(1, int(policy.minApprovals, 1)), Math.max(1, int(policy.expireHours, 72)), policy.allowApprovingDisqualified ? 1 : 0, projectId]);
}

/** Insert or update one proposal. Returns false if it was invalid or belongs to another project. */
export async function saveProposal(db: Db, projectId: string, p: any): Promise<boolean> {
  if (typeof p?.id !== 'string' || !p.failure?.testId) return false;
  const rec = p.recommended != null ? p.candidates?.[p.recommended] : undefined;
  const data = JSON.stringify(p);
  if (data.length > 2_000_000) return false;
  const row = [projectId, clip(p.failure.testId, 1000), clip(p.status, 40) ?? 'pending', clip(p.mode, 20) ?? 'single',
    clip(p.triage?.classification, 40) ?? 'unknown', int((p.triage?.confidence ?? 0) * 100),
    clip(rec?.agent, 100), rec ? int(rec.score) : null, Array.isArray(p.candidates) ? p.candidates.length : 0,
    iso(p.createdAt), now(), data];
  const exists = await db.get('SELECT id FROM proposals WHERE id = ? AND project_id = ?', [p.id, projectId]);
  if (exists) {
    await db.run(`UPDATE proposals SET project_id=?, test_id=?, status=?, mode=?, classification=?, confidence=?, recommended_agent=?, recommended_score=?, candidate_count=?, created_at=?, updated_at=?, data=? WHERE id=?`, [...row, p.id]);
  } else if (await db.get('SELECT id FROM proposals WHERE id = ?', [p.id])) {
    return false; // same id already belongs to another project: never overwrite across projects
  } else {
    await db.run(`INSERT INTO proposals (project_id, test_id, status, mode, classification, confidence, recommended_agent, recommended_score, candidate_count, created_at, updated_at, data, id)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...row, p.id]);
  }
  // The AI's triage tells the team whether an issue is an app bug or a broken test.
  await db.run('UPDATE issues SET classification = ? WHERE project_id = ? AND test_id = ?', [row[4], projectId, row[1]]);
  return true;
}

/** One issue per failing test: opened on first failure, resolved when it passes, reopened if it fails again. */
async function updateIssues(t: Db, projectId: string, at: string, results: any[]) {
  let opened = 0, reopened = 0, resolved = 0;
  for (const r of results) {
    if (r.status === 'skipped') continue;
    const issue = await t.get<{ id: string; status: string; last_seen_at: string }>(
      'SELECT id, status, last_seen_at FROM issues WHERE project_id = ? AND test_id = ?', [projectId, r.test_id]);
    if (r.status === 'passed') {
      if (issue && issue.status === 'open' && at >= issue.last_seen_at) {
        await t.run('UPDATE issues SET status = ?, resolved_at = ? WHERE id = ?', ['resolved', at, issue.id]);
        resolved++;
      }
      continue;
    }
    if (!issue) {
      await t.run(`INSERT INTO issues (id, project_id, test_id, title, file, status, last_error, occurrences, first_seen_at, last_seen_at)
                   VALUES (?,?,?,?,?,?,?,?,?,?)`, [newId(), projectId, r.test_id, r.title, r.file, 'open', r.error, 1, at, at]);
      opened++;
    } else {
      const newer = at >= issue.last_seen_at;
      const reopen = newer && issue.status === 'resolved';
      await t.run(`UPDATE issues SET occurrences = occurrences + 1, title = ?, last_error = CASE WHEN ? = 1 THEN ? ELSE last_error END,
                   last_seen_at = CASE WHEN ? = 1 THEN ? ELSE last_seen_at END, status = ?, resolved_at = CASE WHEN ? = 1 THEN NULL ELSE resolved_at END
                   WHERE id = ?`,
        [r.title, newer ? 1 : 0, r.error, newer ? 1 : 0, at, reopen ? 'open' : issue.status, reopen ? 1 : 0, issue.id]);
      if (reopen) reopened++;
    }
  }
  return { opened, reopened, resolved };
}

export async function logActivity(db: Db, projectId: string | null, actor: string, action: string, details: unknown) {
  await db.run('INSERT INTO activity (id, project_id, actor, action, details, at) VALUES (?,?,?,?,?,?)',
    [newId(), projectId, actor, action, JSON.stringify(details ?? {}), now()]);
}
