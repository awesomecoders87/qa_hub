/** Dashboard pages: projects overview, project dashboard, runs, issues, AI proposals, settings, team. */
import { Hono, type Context } from 'hono';
import type { Db } from './db/index.ts';
import {
  ROLE_INFO, ROLES, isRole, newId, now, projectRole, randomToken, roleAtLeast, sha256, type Role, type User,
} from './auth.ts';
import { ago, duration, html, jsonScript, pct, raw, statusBadge, when, type Safe } from './views/html.ts';
import { layout } from './views/layout.ts';
import { logActivity } from './ingest.ts';

type Env = { Variables: { user: User } };
type Project = { id: string; slug: string; name: string; base_url: string | null; token_hint: string; created_at: string };
type Run = { id: string; agent_run_id: string; started_at: string; total: number; passed: number; failed: number; skipped: number; flaky: number; duration_ms: number; status: string; setup_error: string | null };

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const INVITE_DAYS = 7;
const notice = (msg?: string, tone = 'ok') => (msg ? html`<div class="notice ${tone}">${msg}</div>` : '');
const passRate = (r: { passed: number; total: number; skipped: number }) => pct(r.passed, r.total - r.skipped);
const shortRun = (r: { started_at: string }) => new Date(r.started_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

const projectToken = () => 'qa_proj_' + randomToken(24);

export function projectRoutes(db: Db) {
  const app = new Hono<Env>();

  /** Load a project the current user may see, with their role. 404 if not a member (no existence leak). */
  async function load(c: Context<Env>, need: Role = 'viewer') {
    const project = await db.get<Project>('SELECT id, slug, name, base_url, token_hint, created_at FROM projects WHERE slug = ?', [c.req.param('slug') ?? '']);
    if (!project) return { error: c.html(notFound(c.get('user')), 404) };
    const role = await projectRole(db, c.get('user'), project.id);
    if (!role) return { error: c.html(notFound(c.get('user')), 404) };
    if (!roleAtLeast(role, need)) return { error: c.html(forbidden(c.get('user'), need), 403) };
    return { project, role };
  }

  const page = (c: Context<Env>, title: string, body: Safe, charts = false, active: 'projects' | 'team' = 'projects') =>
    c.html(layout({ title, user: c.get('user'), active, body, charts }));

  const projectHead = (p: Project, role: Role | 'owner', tab: string, extra: Safe | string = '') => html`
    <div class="crumbs"><a href="/">Projects</a> / ${p.name}</div>
    <div class="page-head">
      <div><h1>${p.name}</h1><p class="sub">${p.base_url ? html`Testing <a href="${p.base_url}" rel="noreferrer">${p.base_url}</a> · ` : ''}your role: ${role}</p></div>
      ${extra}
    </div>
    <nav class="tabs">
      ${[['dashboard', 'Dashboard', ''], ['runs', 'Runs', '/runs'], ['issues', 'Issues', '/issues'], ['proposals', 'AI fixes', '/proposals'], ['activity', 'Activity', '/activity'],
        ...(roleAtLeast(role, 'admin') ? [['settings', 'Settings & team', '/settings']] : [])]
        .map(([k, label, path]) => html`<a href="/p/${p.slug}${path}" class="${tab === k ? 'active' : ''}">${label}</a>`)}
    </nav>`;

  // ── Projects overview ─────────────────────────────────────────────────────
  app.get('/', async (c) => {
    const user = c.get('user');
    const projects = user.is_owner
      ? await db.all<Project>('SELECT id, slug, name, base_url, token_hint, created_at FROM projects ORDER BY name')
      : await db.all<Project>(`SELECT p.id, p.slug, p.name, p.base_url, p.token_hint, p.created_at FROM projects p
                               JOIN project_members m ON m.project_id = p.id WHERE m.user_id = ? ORDER BY p.name`, [user.id]);
    const cards: Safe[] = [];
    let totalOpen = 0, failingProjects = 0;
    for (const p of projects) {
      const runs = (await db.all<Run>('SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC LIMIT 20', [p.id])).reverse();
      const last = runs.at(-1);
      const open = Number((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM issues WHERE project_id = ? AND status = 'open'", [p.id]))?.n ?? 0);
      totalOpen += open; if (last && last.status !== 'passed') failingProjects++;
      const chartId = 'spark-' + p.slug;
      cards.push(html`
        <a class="card project-card" href="/p/${p.slug}">
          <div style="display:flex;justify-content:space-between;align-items:start;gap:8px">
            <h2 style="margin:0">${p.name}</h2>${last ? statusBadge(last.status) : html`<span class="badge badge-muted">no runs yet</span>`}
          </div>
          <div class="row"><span>Pass rate (last run)</span><span>Open issues</span></div>
          <div class="row" style="color:var(--text);margin-top:0"><span class="big">${last ? passRate(last) + '%' : '—'}</span><span class="big" style="color:${open ? 'var(--bad)' : 'var(--text)'}">${open}</span></div>
          ${runs.length > 1 ? html`<div class="chart-box small" style="margin-top:8px"><canvas data-chart="${chartId}" aria-label="Pass rate trend for ${p.name}"></canvas></div>
            ${jsonScript(chartId, { type: 'line', data: { labels: runs.map(shortRun), datasets: [{ data: runs.map(passRate), colorKey: 'accent', pointRadius: 0, tension: 0.3, borderWidth: 2 }] },
              options: { plugins: { legend: { display: false }, tooltip: { callbacks: {} } }, scales: { x: { display: false }, y: { display: false, min: 0, max: 100 } }, events: [] } })}` : ''}
          <div class="row"><span>Last run ${ago(last?.started_at)}</span><span>${runs.length ? `${last!.total} tests` : ''}</span></div>
        </a>`);
    }
    return page(c, 'Projects', html`
      <div class="page-head">
        <div><h1>Projects</h1><p class="sub">${projects.length} project${projects.length === 1 ? '' : 's'} · ${totalOpen} open issue${totalOpen === 1 ? '' : 's'} · ${failingProjects} failing</p></div>
        ${user.is_owner ? html`<a class="btn" href="/projects/new">+ Add project</a>` : ''}
      </div>
      ${projects.length ? html`<div class="grid projects">${cards}</div>` : html`
        <div class="card empty">
          <h2>No projects yet</h2>
          <p>${user.is_owner ? html`Add a project, then point its QA agent at this hub. <a href="/projects/new">Add your first project</a>.` : html`You're not in any project yet. Ask an owner or project admin to add <strong>${user.email}</strong> (Project → Settings &amp; team → Invite).`}</p>
        </div>`}`, projects.length > 0);
  });

  // ── New project (owner) ───────────────────────────────────────────────────
  const newProjectForm = (c: Context<Env>, error?: string, v: { name?: string; slug?: string; base_url?: string } = {}) => page(c, 'Add project', html`
    <div class="crumbs"><a href="/">Projects</a> / Add project</div>
    <h1 style="margin-bottom:16px">Add project</h1>
    <div class="card" style="max-width:560px">
      ${notice(error, 'bad')}
      <form class="stack" method="post" action="/projects/new">
        <label>Name <input name="name" required maxlength="80" value="${v.name ?? ''}" placeholder="Relaya website"></label>
        <label>Short id (used in links) <input name="slug" required pattern="[a-z0-9-]{2,40}" maxlength="40" value="${v.slug ?? ''}" placeholder="relaya"></label>
        <label>Site URL (optional) <input name="base_url" type="url" maxlength="300" value="${v.base_url ?? ''}" placeholder="https://example.com"></label>
        <button type="submit">Create project</button>
      </form>
    </div>`);

  app.get('/projects/new', (c) => (c.get('user').is_owner ? newProjectForm(c) : c.html(forbidden(c.get('user'), 'owner'), 403)));
  app.post('/projects/new', async (c) => {
    const user = c.get('user');
    if (!user.is_owner) return c.html(forbidden(user, 'owner'), 403);
    const f = await c.req.parseBody();
    const name = str(f.name), slug = str(f.slug).toLowerCase(), base = str(f.base_url);
    const problem = !name ? 'Enter a name.' : !/^[a-z0-9-]{2,40}$/.test(slug) ? 'Short id: 2–40 lowercase letters, numbers or dashes.'
      : base && !/^https?:\/\//.test(base) ? 'Site URL must start with http:// or https://' : undefined;
    if (problem) return newProjectForm(c, problem, { name, slug, base_url: base });
    if (await db.get('SELECT id FROM projects WHERE slug = ?', [slug])) return newProjectForm(c, 'That short id is taken.', { name, slug, base_url: base });
    const token = projectToken();
    const id = newId();
    await db.run('INSERT INTO projects (id, slug, name, base_url, token_hash, token_hint, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)',
      [id, slug, name, base || null, sha256(token), token.slice(-4), user.id, now()]);
    await logActivity(db, id, user.email, 'project.created', { name });
    const p = (await db.get<Project>('SELECT * FROM projects WHERE id = ?', [id]))!;
    return page(c, 'Project created', html`${projectHead(p, 'owner', 'settings')}${tokenPanel(c, p, token, true)}`);
  });

  /** Shown once, right after the token is created: only its hash is stored. */
  function tokenPanel(c: Context<Env>, p: Project, token: string, isNew: boolean) {
    const origin = new URL(c.req.url).origin;
    return html`
      <div class="notice ok">${isNew ? `Project "${p.name}" created.` : 'New token created. The old token no longer works.'} Copy the token now: it is shown only once.</div>
      <div class="card">
        <h2>Connect the QA agent</h2>
        <p class="muted">1. Save the token as an environment variable on the machine that runs the agent (PowerShell):</p>
        <pre>[Environment]::SetEnvironmentVariable("QA_HUB_TOKEN", "${token}", "User")</pre>
        <p class="muted">2. Add this to the project's <code>qa.config.yaml</code>:</p>
        <pre>hub:\n  url: ${origin}\n  tokenEnv: QA_HUB_TOKEN</pre>
        <p class="muted">3. Results are sent after every <code>qa run</code>. To send what the project already has: <code>qa hub push</code></p>
        <p><a class="btn secondary" href="/p/${p.slug}">Go to project</a></p>
      </div>`;
  }

  // ── Project dashboard ─────────────────────────────────────────────────────
  app.get('/p/:slug', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const { project: p, role } = r;
    const runs = (await db.all<Run>('SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC LIMIT 30', [p.id])).reverse();
    if (!runs.length) {
      return page(c, p.name, html`${projectHead(p, role, 'dashboard')}
        <div class="card empty"><h2>No test runs yet</h2>
        <p>Connect this project's QA agent to start sending results.${roleAtLeast(role, 'admin') ? html` See <a href="/p/${p.slug}/settings">Settings</a> for the token.` : ''}</p></div>`);
    }
    const last = runs.at(-1)!;
    const openIssues = await db.all<any>("SELECT * FROM issues WHERE project_id = ? AND status = 'open' ORDER BY last_seen_at DESC LIMIT 10", [p.id]);
    const openCount = Number((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM issues WHERE project_id = ? AND status = 'open'", [p.id]))?.n ?? 0);
    const runCount = Number((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM runs WHERE project_id = ?', [p.id]))?.n ?? 0);
    const flakyCount = Number((await db.get<{ n: number }>('SELECT COUNT(DISTINCT test_id) AS n FROM test_results WHERE project_id = ? AND is_flaky = 1', [p.id]))?.n ?? 0);
    const pendingFixes = Number((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM proposals WHERE project_id = ? AND status IN ('pending', 'needs_human')", [p.id]))?.n ?? 0);
    const since = runs[0].started_at;
    const topFailing = await db.all<{ test_id: string; title: string; fails: number }>(
      `SELECT test_id, MAX(title) AS title, COUNT(*) AS fails FROM test_results
       WHERE project_id = ? AND status IN ('failed', 'timedOut', 'interrupted') AND run_id IN (SELECT id FROM runs WHERE project_id = ? AND started_at >= ?)
       GROUP BY test_id ORDER BY fails DESC, test_id LIMIT 8`, [p.id, p.id, since]);
    const prev = runs.at(-2);
    const delta = prev ? passRate(last) - passRate(prev) : 0;
    const labels = runs.map(shortRun);
    const urls = runs.map((x) => `/p/${p.slug}/runs/${x.id}`);
    const issueIds = new Map((await db.all<{ id: string; test_id: string }>('SELECT id, test_id FROM issues WHERE project_id = ?', [p.id])).map((i) => [i.test_id, i.id]));

    return page(c, p.name, html`
      ${projectHead(p, role, 'dashboard')}
      <div class="grid kpis">
        <div class="card kpi"><div class="label">Pass rate (last run)</div><div class="value">${passRate(last)}%</div>
          <div class="hint">${prev ? html`${delta > 0 ? '▲' : delta < 0 ? '▼' : '='} ${Math.abs(delta)} pts vs previous run` : 'first run'}</div></div>
        <div class="card kpi"><div class="label">Open issues</div><div class="value" style="color:${openCount ? 'var(--bad)' : 'inherit'}">${openCount}</div><div class="hint"><a href="/p/${p.slug}/issues">see all</a></div></div>
        <div class="card kpi"><div class="label">AI fixes waiting</div><div class="value">${pendingFixes}</div><div class="hint"><a href="/p/${p.slug}/proposals">review</a></div></div>
        <div class="card kpi"><div class="label">Flaky tests</div><div class="value">${flakyCount}</div><div class="hint">pass and fail on the same code</div></div>
        <div class="card kpi"><div class="label">Runs recorded</div><div class="value">${runCount}</div><div class="hint">last ${ago(last.started_at)}</div></div>
      </div>
      <div class="grid two">
        <div class="card"><h2>Pass rate over time</h2><div class="chart-box"><canvas data-chart="trend" aria-label="Pass rate per run"></canvas></div></div>
        <div class="card"><h2>Results per run</h2><div class="chart-box"><canvas data-chart="stack" aria-label="Passed, failed and skipped tests per run"></canvas></div></div>
      </div>
      ${jsonScript('trend', { type: 'line', clickUrls: urls, data: { labels, datasets: [{ label: 'Pass rate %', data: runs.map(passRate), colorKey: 'accent', tension: 0.3, pointRadius: 3 }] },
        options: { plugins: { legend: { display: false } }, scales: { y: { min: 0, max: 100 } } } })}
      ${jsonScript('stack', { type: 'bar', clickUrls: urls, data: { labels, datasets: [
        { label: 'Passed', data: runs.map((x) => x.passed), colorKey: 'passed' },
        { label: 'Failed', data: runs.map((x) => x.failed), colorKey: 'failed' },
        { label: 'Skipped', data: runs.map((x) => x.skipped), colorKey: 'skipped' }] },
        options: { scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } }, plugins: { legend: { position: 'bottom' } } } })}
      <div class="grid two">
        <div class="card">
          <h2>Open issues</h2>
          ${openIssues.length ? html`<div class="table-wrap"><table>
            <tr><th>Test</th><th>Type</th><th class="num">Seen</th><th>Last seen</th></tr>
            ${openIssues.map((i) => html`<tr><td><a href="/p/${p.slug}/issues/${i.id}">${i.title}</a><div class="muted small">${i.file}</div></td>
              <td>${i.classification ? statusBadge(i.classification) : html`<span class="muted small">not triaged</span>`}</td>
              <td class="num">${i.occurrences}×</td><td class="small">${ago(i.last_seen_at)}</td></tr>`)}
          </table></div>` : html`<p class="muted">No open issues. 🎉</p>`}
        </div>
        <div class="card">
          <h2>Most failing tests (last ${runs.length} runs)</h2>
          ${topFailing.length ? html`<div class="table-wrap"><table>
            <tr><th>Test</th><th class="num">Failures</th></tr>
            ${topFailing.map((t) => html`<tr><td>${issueIds.get(t.test_id) ? html`<a href="/p/${p.slug}/issues/${issueIds.get(t.test_id)}">${t.title}</a>` : t.title}</td><td class="num">${t.fails} / ${runs.length}</td></tr>`)}
          </table></div>` : html`<p class="muted">No failures in this period.</p>`}
        </div>
      </div>
      <div class="card">
        <h2>Recent runs</h2>
        ${runsTable(p, runs.slice().reverse().slice(0, 10))}
        <p><a href="/p/${p.slug}/runs">All runs →</a></p>
      </div>`, true);
  });

  const runsTable = (p: Project, runs: Run[]) => html`<div class="table-wrap"><table>
    <tr><th>Run</th><th>Result</th><th class="num">Pass rate</th><th class="num">Passed</th><th class="num">Failed</th><th class="num">Skipped</th><th class="num">Time</th></tr>
    ${runs.map((x) => html`<tr>
      <td><a href="/p/${p.slug}/runs/${x.id}">${when(x.started_at)}</a><div class="muted small">${x.agent_run_id}</div></td>
      <td>${statusBadge(x.status)}${x.flaky ? html` <span class="badge badge-warn">${x.flaky} flaky</span>` : ''}</td>
      <td class="num">${x.status === 'error' ? '—' : passRate(x) + '%'}</td><td class="num">${x.passed}</td><td class="num">${x.failed}</td><td class="num">${x.skipped}</td>
      <td class="num">${duration(x.duration_ms)}</td></tr>`)}
  </table></div>`;

  // ── Runs ──────────────────────────────────────────────────────────────────
  app.get('/p/:slug/runs', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const runs = await db.all<Run>('SELECT * FROM runs WHERE project_id = ? ORDER BY started_at DESC LIMIT 200', [r.project.id]);
    return page(c, `Runs · ${r.project.name}`, html`${projectHead(r.project, r.role, 'runs')}
      <div class="card">${runs.length ? runsTable(r.project, runs) : html`<p class="empty">No runs yet.</p>`}</div>`);
  });

  app.get('/p/:slug/runs/:id', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const { project: p, role } = r;
    const run = await db.get<Run>('SELECT * FROM runs WHERE id = ? AND project_id = ?', [c.req.param('id'), p.id]);
    if (!run) return c.html(notFound(c.get('user')), 404);
    const filter = ['failed', 'passed', 'skipped'].includes(c.req.query('show') ?? '') ? c.req.query('show')! : 'all';
    const all = await db.all<any>('SELECT * FROM test_results WHERE run_id = ? ORDER BY file, line', [run.id]);
    const isFail = (s: string) => !['passed', 'skipped'].includes(s);
    const shown = all.filter((t) => filter === 'all' || (filter === 'failed' ? isFail(t.status) : t.status === filter))
      .sort((a, b) => Number(isFail(b.status)) - Number(isFail(a.status)));
    const slowest = [...all].sort((a, b) => b.duration_ms - a.duration_ms).slice(0, 10);
    const issueIds = new Map((await db.all<{ id: string; test_id: string }>('SELECT id, test_id FROM issues WHERE project_id = ?', [p.id])).map((i) => [i.test_id, i.id]));
    const counts = { all: all.length, failed: all.filter((t) => isFail(t.status)).length, passed: run.passed, skipped: run.skipped } as Record<string, number>;

    return page(c, `Run ${run.agent_run_id}`, html`
      ${projectHead(p, role, 'runs')}
      <div class="page-head" style="margin-top:-8px"><div><h2 style="margin:0">Run ${when(run.started_at)} ${statusBadge(run.status)}</h2><p class="sub small">Agent run id ${run.agent_run_id}</p></div></div>
      ${run.setup_error ? html`<div class="card" style="margin-bottom:16px"><h3>The suite could not start</h3><pre>${run.setup_error}</pre></div>` : ''}
      <div class="grid kpis">
        <div class="card kpi"><div class="label">Pass rate</div><div class="value">${passRate(run)}%</div></div>
        <div class="card kpi"><div class="label">Passed</div><div class="value" style="color:var(--ok)">${run.passed}</div></div>
        <div class="card kpi"><div class="label">Failed</div><div class="value" style="color:var(--bad)">${run.failed}</div></div>
        <div class="card kpi"><div class="label">Skipped</div><div class="value">${run.skipped}</div></div>
        <div class="card kpi"><div class="label">Total test time</div><div class="value">${duration(run.duration_ms)}</div></div>
      </div>
      ${all.length ? html`<div class="grid two">
        <div class="card"><h2>Outcome</h2><div class="chart-box"><canvas data-chart="donut" aria-label="Share of passed, failed and skipped tests"></canvas></div></div>
        <div class="card"><h2>Slowest tests</h2><div class="chart-box"><canvas data-chart="slow" aria-label="Ten slowest tests"></canvas></div></div>
      </div>
      ${jsonScript('donut', { type: 'doughnut', data: { labels: ['Passed', 'Failed', 'Skipped'], datasets: [{ data: [run.passed, run.failed, run.skipped], colorKeys: ['passed', 'failed', 'skipped'] }] },
        options: { cutout: '62%', plugins: { legend: { position: 'bottom' } } } })}
      ${jsonScript('slow', { type: 'bar', data: { labels: slowest.map((t) => t.title.length > 42 ? t.title.slice(0, 40) + '…' : t.title),
        datasets: [{ label: 'Seconds', data: slowest.map((t) => +(t.duration_ms / 1000).toFixed(2)), colorKey: 'accent' }] },
        options: { indexAxis: 'y', plugins: { legend: { display: false } }, scales: { x: { beginAtZero: true } } } })}` : ''}
      <div class="card">
        <h2>Tests</h2>
        <div class="filters">${['all', 'failed', 'passed', 'skipped'].map((k) => html`<a href="?show=${k}" class="${filter === k ? 'active' : ''}">${k} (${counts[k]})</a>`)}</div>
        <div class="table-wrap"><table>
          <tr><th>Status</th><th>Test</th><th class="num">Time</th></tr>
          ${shown.map((t) => html`<tr>
            <td>${statusBadge(t.status)}${t.is_flaky ? html` <span class="badge badge-warn">flaky</span>` : ''}</td>
            <td>${issueIds.get(t.test_id) && isFail(t.status) ? html`<a href="/p/${p.slug}/issues/${issueIds.get(t.test_id)}">${t.title}</a>` : t.title}
              <div class="muted small">${t.file}:${t.line}</div>
              ${t.error ? html`<details><summary>Error</summary><pre>${t.error}</pre></details>` : ''}</td>
            <td class="num">${duration(t.duration_ms)}</td></tr>`)}
        </table></div>
      </div>`, all.length > 0);
  });

  // ── Issues ────────────────────────────────────────────────────────────────
  app.get('/p/:slug/issues', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const { project: p, role } = r;
    const filter = ['open', 'resolved', 'all'].includes(c.req.query('status') ?? '') ? c.req.query('status')! : 'open';
    const issues = await db.all<any>(
      `SELECT i.*, u.name AS assignee FROM issues i LEFT JOIN users u ON u.id = i.assignee_id WHERE i.project_id = ? ${filter === 'all' ? '' : 'AND i.status = ?'}
       ORDER BY CASE WHEN i.status = 'open' THEN 0 ELSE 1 END, i.last_seen_at DESC LIMIT 500`, filter === 'all' ? [p.id] : [p.id, filter]);
    const counts = Object.fromEntries((await db.all<{ status: string; n: number }>('SELECT status, COUNT(*) AS n FROM issues WHERE project_id = ? GROUP BY status', [p.id])).map((x) => [x.status, Number(x.n)]));
    counts.all = (counts.open ?? 0) + (counts.resolved ?? 0);
    return page(c, `Issues · ${p.name}`, html`
      ${projectHead(p, role, 'issues')}
      <div class="card">
        <p class="muted small" style="margin-top:0">An issue is one failing test. It opens on the first failure, resolves when the test passes again, and reopens if it fails later.</p>
        <div class="filters">${['open', 'resolved', 'all'].map((k) => html`<a href="?status=${k}" class="${filter === k ? 'active' : ''}">${k} (${counts[k] ?? 0})</a>`)}</div>
        ${issues.length ? html`<div class="table-wrap"><table>
          <tr><th>Status</th><th>Test</th><th>Type</th><th class="num">Failures</th><th>First seen</th><th>Last seen</th><th>Assignee</th></tr>
          ${issues.map((i) => html`<tr><td>${statusBadge(i.status)}</td>
            <td><a href="/p/${p.slug}/issues/${i.id}">${i.title}</a><div class="muted small">${i.file}</div></td>
            <td>${i.classification ? statusBadge(i.classification) : html`<span class="muted small">not triaged</span>`}</td>
            <td class="num">${i.occurrences}</td><td class="small">${ago(i.first_seen_at)}</td><td class="small">${ago(i.last_seen_at)}</td>
            <td class="small">${i.assignee ?? html`<span class="muted">—</span>`}</td></tr>`)}
        </table></div>` : html`<p class="empty">Nothing here.</p>`}
      </div>`);
  });

  app.get('/p/:slug/issues/:id', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const { project: p, role } = r;
    const issue = await db.get<any>('SELECT i.*, u.name AS assignee FROM issues i LEFT JOIN users u ON u.id = i.assignee_id WHERE i.id = ? AND i.project_id = ?', [c.req.param('id'), p.id]);
    if (!issue) return c.html(notFound(c.get('user')), 404);
    const history = (await db.all<{ status: string; started_at: string; run_id: string }>(
      `SELECT t.status, r.started_at, r.id AS run_id FROM test_results t JOIN runs r ON r.id = t.run_id
       WHERE t.project_id = ? AND t.test_id = ? ORDER BY r.started_at DESC LIMIT 40`, [p.id, issue.test_id])).reverse();
    const proposals = await db.all<any>('SELECT * FROM proposals WHERE project_id = ? AND test_id = ? ORDER BY created_at DESC', [p.id, issue.test_id]);
    const canAssign = roleAtLeast(role, 'developer');
    const members = canAssign ? await projectMembers(p.id) : [];
    return page(c, issue.title, html`
      ${projectHead(p, role, 'issues')}
      ${notice(c.req.query('saved') ? 'Saved.' : undefined)}
      <div class="page-head" style="margin-top:-8px"><div>
        <h2 style="margin:0">${issue.title} ${statusBadge(issue.status)} ${issue.classification ? statusBadge(issue.classification) : ''}</h2>
        <p class="sub small">${issue.file} · failed ${issue.occurrences}× · first ${when(issue.first_seen_at)} · last ${when(issue.last_seen_at)}${issue.resolved_at ? ` · resolved ${when(issue.resolved_at)}` : ''}</p>
      </div></div>
      <div class="grid two">
        <div class="card"><h3>History (last ${history.length} runs, oldest → newest)</h3>
          <div class="strip">${history.map((h) => html`<a href="/p/${p.slug}/runs/${h.run_id}" title="${when(h.started_at)}: ${h.status}"><span class="s-${h.status}"></span></a>`)}</div>
          <p class="muted small">Green = passed, red = failed, grey = skipped. Click a bar to open that run.</p></div>
        <div class="card"><h3>Assignee</h3>
          ${canAssign ? html`<form class="inline" method="post" action="/p/${p.slug}/issues/${issue.id}/assign">
            <label>Person <select name="user_id"><option value="">Nobody</option>
              ${members.map((m) => html`<option value="${m.id}" ${m.id === issue.assignee_id ? raw('selected') : ''}>${m.name} (${m.role})</option>`)}</select></label>
            <button type="submit">Save</button></form>` : html`<p>${issue.assignee ?? 'Nobody'}</p>`}
        </div>
      </div>
      <div class="card" style="margin-bottom:16px"><h3>Latest error</h3><pre>${issue.last_error ?? 'No error text recorded.'}</pre></div>
      <div class="card"><h3>AI fix proposals for this test</h3>${proposalsTable(p, proposals)}</div>`);
  });

  app.post('/p/:slug/issues/:id/assign', async (c) => {
    const r = await load(c, 'developer'); if (r.error) return r.error;
    const f = await c.req.parseBody();
    const uid = str(f.user_id);
    if (uid && !(await projectMembers(r.project.id)).some((m) => m.id === uid)) return c.text('Not a member of this project', 400);
    const ok = await db.run('UPDATE issues SET assignee_id = ? WHERE id = ? AND project_id = ?', [uid || null, c.req.param('id'), r.project.id]);
    if (!ok.changes) return c.html(notFound(c.get('user')), 404);
    await logActivity(db, r.project.id, c.get('user').email, 'issue.assigned', { issue: c.req.param('id'), to: uid || null });
    return c.redirect(`/p/${r.project.slug}/issues/${c.req.param('id')}?saved=1`);
  });

  /** Members who can be assigned: explicit members plus workspace owners. */
  async function projectMembers(projectId: string) {
    return db.all<{ id: string; name: string; email: string; role: string }>(
      `SELECT u.id, u.name, u.email, m.role FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ?
       UNION SELECT u.id, u.name, u.email, 'owner' AS role FROM users u WHERE u.is_owner = 1 ORDER BY name`, [projectId]);
  }

  // ── AI fix proposals ──────────────────────────────────────────────────────
  const proposalsTable = (p: Project, rows: any[]) => rows.length ? html`<div class="table-wrap"><table>
    <tr><th>Proposal</th><th>Status</th><th>AI triage</th><th>Mode</th><th>Recommended</th><th>Created</th></tr>
    ${rows.map((x) => html`<tr><td><a href="/p/${p.slug}/proposals/${x.id}">${x.id}</a><div class="muted small">${x.test_id.split(' › ').slice(-1)[0]}</div></td>
      <td>${statusBadge(x.status)}</td><td>${statusBadge(x.classification)} <span class="muted small">${x.confidence}%</span></td>
      <td class="small">${x.mode === 'arena' ? `arena (${x.candidate_count})` : 'single'}</td>
      <td class="small">${x.recommended_agent ? `${x.recommended_agent} · score ${x.recommended_score}` : html`<span class="muted">none</span>`}</td>
      <td class="small">${ago(x.created_at)}</td></tr>`)}
  </table></div>` : html`<p class="muted">No AI fix proposals yet. They appear after <code>qa fix</code> or <code>qa cycle</code> runs in the project.</p>`;

  app.get('/p/:slug/proposals', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const rows = await db.all<any>('SELECT * FROM proposals WHERE project_id = ? ORDER BY created_at DESC LIMIT 300', [r.project.id]);
    return page(c, `AI fixes · ${r.project.name}`, html`${projectHead(r.project, r.role, 'proposals')}
      <div class="card"><p class="muted small" style="margin-top:0">Fixes the QA agent proposed. Nothing is applied until a person approves it.
      People with the <strong>approver</strong> role can approve or reject here; the project's agent applies the decision the next
      time it runs <code>qa hub sync</code> (it re-checks the policy and that the code change is exactly what was approved).</p>
      ${proposalsTable(r.project, rows)}</div>`);
  });

  // ── Decisions (approve / reject / deploy from the browser) ───────────────
  type Policy = { min_approvals: number; approval_expire_hours: number; allow_approving_disqualified: number; agent_seen_at: string | null };
  const policyOf = async (projectId: string) => (await db.get<Policy>(
    'SELECT min_approvals, approval_expire_hours, allow_approving_disqualified, agent_seen_at FROM projects WHERE id = ?', [projectId]))!;
  const queuedFor = (projectId: string, proposalId: string) => db.all<any>(
    "SELECT * FROM decisions WHERE project_id = ? AND proposal_id = ? AND status = 'queued' ORDER BY created_at", [projectId, proposalId]);
  const isExpired = (createdAt: string, pol: Policy) => Date.now() - Date.parse(createdAt) > pol.approval_expire_hours * 3600_000;

  /** Why this user can't make this decision now, or null if they can. Mirrors the agent's own checks. */
  async function decisionProblem(kind: string, p: Project, row: any, user: User, f: { candidate?: string; reason?: string }) {
    const d = JSON.parse(row.data);
    const cands: any[] = Array.isArray(d.candidates) ? d.candidates : [];
    const pol = await policyOf(p.id);
    const queued = await queuedFor(p.id, row.id);
    const me = user.email.toLowerCase();
    if (queued.some((q) => q.kind === 'reject')) return 'A rejection is already waiting for the agent.';
    if (kind === 'approve') {
      if (!['pending', 'approved'].includes(row.status)) return `This proposal is ${row.status}; only pending proposals can be approved.`;
      if (!cands.length) return 'There is no code change to approve.';
      if (isExpired(row.created_at, pol)) return `This proposal is older than ${pol.approval_expire_hours} hours. Run "qa fix" again for a fresh, re-verified one.`;
      const c = cands.find((x) => x.label === f.candidate);
      if (!c) return 'Choose one of the candidates.';
      if (c.disqualified && !pol.allow_approving_disqualified) return `Candidate ${c.label} was disqualified; the policy does not allow approving it.`;
      const chosen = d.chosen != null ? cands[d.chosen]?.label : queued.find((q) => q.kind === 'approve')?.candidate_label;
      if (chosen && chosen !== c.label) return `Candidate ${chosen} was already chosen by another approver.`;
      if ((d.approvals ?? []).some((a: any) => String(a.by).toLowerCase() === me) || queued.some((q) => q.kind === 'approve' && q.decided_by_email.toLowerCase() === me))
        return 'You have already approved this proposal.';
      return null;
    }
    if (kind === 'reject') {
      if (['deployed', 'rejected'].includes(row.status)) return `This proposal is already ${row.status}.`;
      if (!f.reason || f.reason.length < 5) return 'Please give a reason (the agent learns from it).';
      return null;
    }
    if (kind === 'deploy') {
      if (queued.some((q) => q.kind === 'deploy')) return 'A deploy request is already waiting for the agent.';
      const approvals = (d.approvals?.length ?? 0) + queued.filter((q) => q.kind === 'approve').length;
      const ready = ['approved', 'deploy_failed'].includes(row.status) || (row.status === 'pending' && approvals >= pol.min_approvals);
      if (!ready) return `It needs ${pol.min_approvals} approval(s) before it can be deployed.`;
      if (isExpired(row.created_at, pol)) return 'The approval has expired. Run "qa fix" again.';
      return null;
    }
    return 'Unknown decision.';
  }

  async function decide(c: Context<Env>, kind: 'approve' | 'reject' | 'deploy') {
    const r = await load(c, 'approver'); if (r.error) return r.error;
    const row = await db.get<any>('SELECT * FROM proposals WHERE id = ? AND project_id = ?', [c.req.param('id') ?? '', r.project.id]);
    if (!row) return c.html(notFound(c.get('user')), 404);
    const f = await c.req.parseBody();
    const user = c.get('user');
    const input = { candidate: str(f.candidate).toUpperCase(), reason: str(f.reason).slice(0, 2000) };
    const problem = await decisionProblem(kind, r.project, row, user, input);
    if (problem) return proposalPage(c, r.project, r.role, row.id, notice(problem, 'bad'), 400);
    const d = JSON.parse(row.data);
    const cand = kind === 'approve' ? (d.candidates as any[]).find((x) => x.label === input.candidate) : undefined;
    const comment = kind === 'reject' ? input.reason : str(f.comment).slice(0, 2000) || null;
    await db.run(`INSERT INTO decisions (id, project_id, proposal_id, kind, candidate_label, diff_hash, comment, decided_by, decided_by_email, decided_by_name, status, created_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,'queued',?)`,
      [newId(), r.project.id, row.id, kind, cand?.label ?? null, cand?.diffHash ?? null, comment, user.id, user.email, user.name, now()]);
    await logActivity(db, r.project.id, user.email, `decision.${kind}`, { proposal: row.id, candidate: cand?.label, comment });
    if (kind === 'approve' && str(f.and_deploy) === '1' && !(await decisionProblem('deploy', r.project, row, user, {}))) {
      await db.run(`INSERT INTO decisions (id, project_id, proposal_id, kind, decided_by, decided_by_email, decided_by_name, status, created_at)
                    VALUES (?,?,?,'deploy',?,?,?,'queued',?)`, [newId(), r.project.id, row.id, user.id, user.email, user.name, now()]);
      await logActivity(db, r.project.id, user.email, 'decision.deploy', { proposal: row.id });
    }
    return c.redirect(`/p/${r.project.slug}/proposals/${row.id}?queued=${kind}`);
  }

  app.post('/p/:slug/proposals/:id/approve', (c) => decide(c, 'approve'));
  app.post('/p/:slug/proposals/:id/reject', (c) => decide(c, 'reject'));
  app.post('/p/:slug/proposals/:id/deploy', (c) => decide(c, 'deploy'));

  /** Withdraw a decision the agent hasn't picked up yet (its author, or a project admin). */
  app.post('/p/:slug/proposals/:id/decisions/:did/cancel', async (c) => {
    const r = await load(c, 'approver'); if (r.error) return r.error;
    const user = c.get('user');
    const q = await db.get<any>("SELECT * FROM decisions WHERE id = ? AND project_id = ? AND proposal_id = ? AND status = 'queued'", [c.req.param('did') ?? '', r.project.id, c.req.param('id') ?? '']);
    if (!q) return c.html(notFound(user), 404);
    if (q.decided_by !== user.id && !roleAtLeast(r.role, 'admin')) return c.html(forbidden(user, 'admin'), 403);
    await db.run("UPDATE decisions SET status = 'cancelled', result = ?, applied_at = ? WHERE id = ?", [`Withdrawn by ${user.email}`, now(), q.id]);
    await logActivity(db, r.project.id, user.email, 'decision.cancelled', { proposal: q.proposal_id, kind: q.kind });
    return c.redirect(`/p/${r.project.slug}/proposals/${q.proposal_id}?cancelled=1`);
  });

  app.get('/p/:slug/proposals/:id', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const q = c.req.query();
    const flash = q.queued ? notice(`Saved. The ${q.queued} decision is waiting for the project's agent: it is applied the next time the agent runs "qa hub sync".`, 'info')
      : q.cancelled ? notice('Decision withdrawn.', 'info') : '';
    return proposalPage(c, r.project, r.role, c.req.param('id') ?? '', flash);
  });

  async function proposalPage(c: Context<Env>, p: Project, role: Role | 'owner', id: string, flash: Safe | string = '', status: 200 | 400 = 200) {
    const row = await db.get<any>('SELECT * FROM proposals WHERE id = ? AND project_id = ?', [id, p.id]);
    if (!row) return c.html(notFound(c.get('user')), 404);
    const d = JSON.parse(row.data);
    const cands: any[] = Array.isArray(d.candidates) ? d.candidates : [];
    const user = c.get('user');
    const pol = await policyOf(p.id);
    const history = await db.all<any>('SELECT * FROM decisions WHERE project_id = ? AND proposal_id = ? ORDER BY created_at DESC', [p.id, row.id]);
    const queued = history.filter((x) => x.status === 'queued');
    const canDecide = roleAtLeast(role, 'approver');
    const [approveBlock, rejectBlock, deployBlock] = canDecide ? await Promise.all([
      decisionProblem('approve', p, row, user, { candidate: cands[d.chosen ?? d.recommended ?? -1]?.label ?? cands.find((x) => !x.disqualified)?.label }),
      decisionProblem('reject', p, row, user, { reason: 'placeholder' }),
      decisionProblem('deploy', p, row, user, {}),
    ]) : [null, null, null];
    const pickable = cands.filter((x) => !x.disqualified || pol.allow_approving_disqualified);
    const defaultLabel = cands[d.chosen ?? -1]?.label ?? queued.find((x) => x.kind === 'approve')?.candidate_label ?? cands[d.recommended ?? -1]?.label ?? pickable[0]?.label;
    const icon: Record<string, string> = { approve: '✅', reject: '❌', deploy: '🚀' };
    const verb: Record<string, string> = { approve: 'Approve', reject: 'Reject', deploy: 'Deploy request' };

    const decisionCard = canDecide ? html`<div class="card" style="margin-bottom:16px"><h3>Your decision</h3>
      <p class="muted small" style="margin-top:0">Needs ${pol.min_approvals} approval(s) · proposals expire after ${pol.approval_expire_hours} h ·
        agent last connected: ${pol.agent_seen_at ? ago(pol.agent_seen_at) : 'never'}. Your decision is recorded here, then the agent applies it
        (<code>qa hub sync</code>) and re-checks it against its own policy.</p>
      <div class="grid two">
        <div>${approveBlock && !/already chosen|choose one/i.test(approveBlock) ? html`<p class="muted small">Approve: ${approveBlock}</p>` : html`
          <form class="stack" method="post" action="/p/${p.slug}/proposals/${row.id}/approve">
            <label>Candidate <select name="candidate">${pickable.map((x) => html`<option value="${x.label}" ${x.label === defaultLabel ? raw('selected') : ''}>${x.label} · ${x.agent} · score ${x.score}${x.label === cands[d.recommended ?? -1]?.label ? ' (recommended)' : ''}</option>`)}</select></label>
            <label>Comment (optional) <input name="comment" maxlength="2000"></label>
            <label style="display:flex;gap:8px;align-items:center;font-weight:400"><input type="checkbox" name="and_deploy" value="1" style="width:auto"> Also deploy once approved</label>
            <button type="submit">Approve</button>
          </form>`}</div>
        <div>${rejectBlock ? html`<p class="muted small">Reject: ${rejectBlock}</p>` : html`
          <form class="stack" method="post" action="/p/${p.slug}/proposals/${row.id}/reject">
            <label>Reason (the agent learns from it) <input name="reason" required minlength="5" maxlength="2000"></label>
            <button class="danger" type="submit">Reject</button>
          </form>`}
          ${deployBlock ? '' : html`<form method="post" action="/p/${p.slug}/proposals/${row.id}/deploy" style="margin-top:12px"
            onsubmit="return confirm('Ask the agent to deploy this fix (it creates a git branch and runs the policy checks)?')">
            <button class="secondary" type="submit">Request deploy</button></form>`}
        </div>
      </div></div>` : '';

    return c.html(layout({ title: `Proposal ${row.id}`, user, active: 'projects', body: html`
      ${projectHead(p, role, 'proposals')}
      ${flash}
      <div class="page-head" style="margin-top:-8px"><div><h2 style="margin:0">Proposal ${row.id} ${statusBadge(row.status)}</h2>
        <p class="sub small">${row.test_id} · ${row.mode} · created ${when(row.created_at)}</p></div></div>
      ${queued.length ? html`<div class="notice info">⏳ Waiting for the agent (<code>qa hub sync</code>):
        ${queued.map((x) => html`<div>${icon[x.kind]} ${verb[x.kind]}${x.candidate_label ? ` candidate ${x.candidate_label}` : ''} by <strong>${x.decided_by_name}</strong> ${ago(x.created_at)}
          ${canDecide && (x.decided_by === user.id || roleAtLeast(role, 'admin')) ? html`<form class="inline" method="post" action="/p/${p.slug}/proposals/${row.id}/decisions/${x.id}/cancel" style="display:inline">
            <button class="secondary" type="submit" style="padding:2px 8px">Withdraw</button></form>` : ''}</div>`)}</div>` : ''}
      ${decisionCard}
      <div class="grid two">
        <div class="card"><h3>AI triage: ${statusBadge(row.classification)} <span class="muted small">${row.confidence}% confident</span></h3>
          <p>${d.triage?.explanation ?? ''}</p>${d.triage?.specEvidence ? html`<p class="muted small">Spec: ${d.triage.specEvidence}</p>` : ''}</div>
        <div class="card"><h3>Error</h3><pre>${String(d.failure?.error ?? '').slice(0, 3000)}</pre></div>
      </div>
      ${d.approvals?.length || d.rejection || d.deploy ? html`<div class="card" style="margin-bottom:16px"><h3>Decisions</h3>
        ${(d.approvals ?? []).map((a: any) => html`<p>✅ Approved by <strong>${a.by}</strong> ${when(a.at)}${a.comment ? ` — "${a.comment}"` : ''}</p>`)}
        ${d.rejection ? html`<p>❌ Rejected by <strong>${d.rejection.by}</strong> ${when(d.rejection.at)} — "${d.rejection.reason}"</p>` : ''}
        ${d.deploy ? html`<p>${d.deploy.ok ? '🚀 Deployed' : '⚠️ Deploy failed'} by <strong>${d.deploy.by}</strong> ${when(d.deploy.at)}${d.deploy.branch ? ` on ${d.deploy.branch}` : ''}</p>` : ''}
      </div>` : ''}
      ${history.length ? html`<div class="card" style="margin-bottom:16px"><h3>Decisions made in the hub</h3><div class="table-wrap"><table>
        <tr><th>When</th><th>Who</th><th>Decision</th><th>Status</th><th>Agent's answer</th></tr>
        ${history.map((x) => html`<tr><td class="small">${when(x.created_at)}</td><td class="small">${x.decided_by_name}</td>
          <td class="small">${icon[x.kind]} ${verb[x.kind]}${x.candidate_label ? ` ${x.candidate_label}` : ''}${x.comment ? html`<div class="muted">"${x.comment}"</div>` : ''}</td>
          <td>${statusBadge(x.status)}</td><td class="small muted">${x.result ?? ''}</td></tr>`)}
      </table></div></div>` : ''}
      <div class="card"><h3>Candidates (${cands.length})</h3>
        ${cands.length ? cands.map((x, i) => html`
          <div style="border-top:1px solid var(--border);padding-top:12px;margin-top:12px">
            <h3>${x.label} · ${x.agent} <span class="muted small">(${x.strategy}, ${x.model})</span>
              ${i === d.recommended ? html`<span class="badge badge-ok">recommended</span>` : ''} ${x.disqualified ? html`<span class="badge badge-bad">disqualified</span>` : ''}
              <span class="muted small">score ${x.score} · objective ${x.objectiveScore} · judge ${x.judgeScore}</span></h3>
            <p>${x.summary}</p>
            ${x.reasons?.length ? html`<ul class="small muted">${x.reasons.map((s: string) => html`<li>${s}</li>`)}</ul>` : ''}
            <details><summary>Code change</summary><pre>${x.diff || 'No diff.'}</pre></details>
          </div>`) : html`<p class="muted">No code change was proposed: this needs a human decision (see triage).</p>`}
      </div>` }), status);
  }

  // ── Activity ──────────────────────────────────────────────────────────────
  app.get('/p/:slug/activity', async (c) => {
    const r = await load(c); if (r.error) return r.error;
    const rows = await db.all<any>('SELECT * FROM activity WHERE project_id = ? ORDER BY at DESC LIMIT 200', [r.project.id]);
    return page(c, `Activity · ${r.project.name}`, html`${projectHead(r.project, r.role, 'activity')}
      <div class="card">${rows.length ? html`<div class="table-wrap"><table><tr><th>When</th><th>Who</th><th>What</th><th>Details</th></tr>
        ${rows.map((a) => html`<tr><td class="small">${when(a.at)}</td><td class="small">${a.actor}</td><td><code>${a.action}</code></td><td class="small muted">${a.details}</td></tr>`)}
      </table></div>` : html`<p class="empty">No activity yet.</p>`}</div>`);
  });

  // ── Settings & team (project admin) ───────────────────────────────────────
  app.get('/p/:slug/settings', async (c) => {
    const r = await load(c, 'admin'); if (r.error) return r.error;
    return settingsPage(c, r.project, r.role);
  });

  async function settingsPage(c: Context<Env>, p: Project, role: Role | 'owner', flash?: Safe | string, inviteLink?: string) {
    const members = await db.all<any>('SELECT u.id, u.name, u.email, m.role, m.added_at FROM project_members m JOIN users u ON u.id = m.user_id WHERE m.project_id = ? ORDER BY u.name', [p.id]);
    const invites = await db.all<any>('SELECT id, email, role, expires_at FROM invites WHERE project_id = ? AND accepted_at IS NULL AND expires_at > ? ORDER BY created_at DESC', [p.id, now()]);
    const me = c.get('user');
    const roleSelect = (name: string, selected?: string) => html`<select name="${name}">${ROLES.map((x) => html`<option value="${x}" ${x === selected ? raw('selected') : ''}>${x}</option>`)}</select>`;
    return page(c, `Settings · ${p.name}`, html`
      ${projectHead(p, role, 'settings')}
      ${typeof flash === 'string' ? notice(flash) : flash ?? ''}
      ${inviteLink ? html`<div class="card" style="margin-bottom:16px"><h3>Invite link</h3>
        <p class="muted small">Send this link to the person. It works once and expires in ${INVITE_DAYS} days. (Sending it by email automatically comes with the alerts step.)</p>
        <div class="copy"><input readonly value="${inviteLink}" onclick="this.select()"><button type="button" onclick="navigator.clipboard.writeText(this.previousElementSibling.value);this.textContent='Copied'">Copy</button></div></div>` : ''}
      <div class="grid two">
        <div class="card"><h2>Add a teammate</h2><p class="muted small" style="margin-top:0">If they already registered, they are added right away. Otherwise you get an invite link to send them.</p>
          <form class="stack" method="post" action="/p/${p.slug}/invites">
            <label>Email <input name="email" type="email" required maxlength="200"></label>
            <label>Role ${roleSelect('role', 'developer')}</label>
            <button type="submit">Add teammate</button>
          </form>
          <ul class="small muted">${ROLES.map((x) => html`<li><strong>${x}</strong>: ${ROLE_INFO[x]}</li>`)}</ul>
        </div>
        <div class="card"><h2>Agent connection</h2>
          <p class="muted small">The QA agent sends results with this project's token. Current token ends in <code>…${p.token_hint}</code>.</p>
          <form method="post" action="/p/${p.slug}/token" onsubmit="return confirm('Create a new token? The current one stops working immediately.')">
            <button class="secondary" type="submit">Create a new token</button></form>
        </div>
      </div>
      <div class="card" style="margin-bottom:16px"><h2>Members</h2>
        ${members.length ? html`<div class="table-wrap"><table><tr><th>Name</th><th>Email</th><th>Role</th><th></th></tr>
          ${members.map((m) => html`<tr><td>${m.name}</td><td class="small">${m.email}</td>
            <td><form class="inline" method="post" action="/p/${p.slug}/members/${m.id}">${roleSelect('role', m.role)}<button class="secondary" type="submit">Change</button></form></td>
            <td>${m.id !== me.id ? html`<form method="post" action="/p/${p.slug}/members/${m.id}/remove" onsubmit="return confirm('Remove this person from the project?')"><button class="danger" type="submit">Remove</button></form>` : ''}</td></tr>`)}
        </table></div>` : html`<p class="muted">No members yet besides the workspace owner(s).</p>`}
      </div>
      ${invites.length ? html`<div class="card"><h2>Pending invites</h2><div class="table-wrap"><table><tr><th>Email</th><th>Role</th><th>Expires</th><th></th></tr>
        ${invites.map((i) => html`<tr><td>${i.email}</td><td>${i.role}</td><td class="small">${when(i.expires_at)}</td>
          <td><form method="post" action="/p/${p.slug}/invites/${i.id}/revoke"><button class="danger" type="submit">Revoke</button></form></td></tr>`)}
      </table></div></div>` : ''}`);
  }

  app.post('/p/:slug/invites', async (c) => {
    const r = await load(c, 'admin'); if (r.error) return r.error;
    const f = await c.req.parseBody();
    const email = str(f.email).toLowerCase(), role = str(f.role);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !isRole(role)) return settingsPage(c, r.project, r.role, html`<div class="notice bad">Enter a valid email and role.</div>`);
    // Already has an account (e.g. registered themselves): add them straight away, no link needed.
    const existing = await db.get<{ id: string; name: string; is_owner: number }>('SELECT id, name, is_owner FROM users WHERE email = ?', [email]);
    if (existing) {
      if (existing.is_owner) return settingsPage(c, r.project, r.role, `${existing.name} is a workspace owner and already has access to every project.`);
      await db.tx(async (t) => {
        await t.run('DELETE FROM project_members WHERE project_id = ? AND user_id = ?', [r.project.id, existing.id]);
        await t.run('INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?,?,?,?)', [r.project.id, existing.id, role, now()]);
      });
      await logActivity(db, r.project.id, c.get('user').email, 'member.added', { email, role });
      return settingsPage(c, r.project, r.role, `${existing.name} (${email}) already had an account and was added as ${role}.`);
    }
    const token = randomToken();
    await db.run('INSERT INTO invites (id, token_hash, email, project_id, role, invited_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
      [newId(), sha256(token), email, r.project.id, role, c.get('user').id, now(), new Date(Date.now() + INVITE_DAYS * 864e5).toISOString()]);
    await logActivity(db, r.project.id, c.get('user').email, 'invite.created', { email, role });
    return settingsPage(c, r.project, r.role, `Invite created for ${email} as ${role}.`, `${new URL(c.req.url).origin}/invite/${token}`);
  });

  app.post('/p/:slug/invites/:id/revoke', async (c) => {
    const r = await load(c, 'admin'); if (r.error) return r.error;
    await db.run('DELETE FROM invites WHERE id = ? AND project_id = ? AND accepted_at IS NULL', [c.req.param('id'), r.project.id]);
    await logActivity(db, r.project.id, c.get('user').email, 'invite.revoked', { id: c.req.param('id') });
    return c.redirect(`/p/${r.project.slug}/settings`);
  });

  app.post('/p/:slug/members/:uid', async (c) => {
    const r = await load(c, 'admin'); if (r.error) return r.error;
    const role = str((await c.req.parseBody()).role);
    if (!isRole(role)) return c.text('Bad role', 400);
    await db.run('UPDATE project_members SET role = ? WHERE project_id = ? AND user_id = ?', [role, r.project.id, c.req.param('uid')]);
    await logActivity(db, r.project.id, c.get('user').email, 'member.role_changed', { user: c.req.param('uid'), role });
    return c.redirect(`/p/${r.project.slug}/settings`);
  });

  app.post('/p/:slug/members/:uid/remove', async (c) => {
    const r = await load(c, 'admin'); if (r.error) return r.error;
    if (c.req.param('uid') === c.get('user').id) return c.text('You cannot remove yourself', 400);
    await db.run('DELETE FROM project_members WHERE project_id = ? AND user_id = ?', [r.project.id, c.req.param('uid')]);
    await db.run('UPDATE issues SET assignee_id = NULL WHERE project_id = ? AND assignee_id = ?', [r.project.id, c.req.param('uid')]);
    await logActivity(db, r.project.id, c.get('user').email, 'member.removed', { user: c.req.param('uid') });
    return c.redirect(`/p/${r.project.slug}/settings`);
  });

  app.post('/p/:slug/token', async (c) => {
    const r = await load(c, 'admin'); if (r.error) return r.error;
    const token = projectToken();
    await db.run('UPDATE projects SET token_hash = ?, token_hint = ? WHERE id = ?', [sha256(token), token.slice(-4), r.project.id]);
    await logActivity(db, r.project.id, c.get('user').email, 'token.rotated', {});
    return page(c, 'New token', html`${projectHead(r.project, r.role, 'settings')}${tokenPanel(c, r.project, token, false)}`);
  });

  // ── Team (workspace owner) ────────────────────────────────────────────────
  app.get('/team', async (c) => teamPage(c));
  async function teamPage(c: Context<Env>, flash?: string, inviteLink?: string) {
    if (!c.get('user').is_owner) return c.html(forbidden(c.get('user'), 'owner'), 403);
    const users = await db.all<any>(`SELECT u.id, u.name, u.email, u.is_owner, u.last_login_at,
      (SELECT COUNT(*) FROM project_members m WHERE m.user_id = u.id) AS projects FROM users u ORDER BY u.name`);
    return page(c, 'Team', html`
      <div class="page-head"><div><h1>Team</h1><p class="sub">Everyone with a QA Hub account. Invite people to a project from that project's Settings.</p></div></div>
      ${notice(flash)}
      ${inviteLink ? html`<div class="card" style="margin-bottom:16px"><h3>Owner invite link</h3><div class="copy"><input readonly value="${inviteLink}" onclick="this.select()">
        <button type="button" onclick="navigator.clipboard.writeText(this.previousElementSibling.value);this.textContent='Copied'">Copy</button></div></div>` : ''}
      <div class="card" style="margin-bottom:16px"><div class="table-wrap"><table><tr><th>Name</th><th>Email</th><th>Workspace role</th><th class="num">Projects</th><th>Last login</th></tr>
        ${users.map((u) => html`<tr><td>${u.name}</td><td class="small">${u.email}</td><td>${u.is_owner ? html`<span class="badge badge-info">owner</span>` : 'member'}</td>
          <td class="num">${u.is_owner ? 'all' : u.projects}</td><td class="small">${ago(u.last_login_at)}</td></tr>`)}
      </table></div></div>
      <div class="card" style="max-width:560px"><h2>Invite another owner</h2>
        <p class="muted small">Owners see and manage every project. Give this only to people who run the workspace.</p>
        <form class="inline" method="post" action="/team/invite-owner"><label>Email <input name="email" type="email" required></label><button type="submit">Create invite link</button></form>
      </div>`, false, 'team');
  }

  app.post('/team/invite-owner', async (c) => {
    if (!c.get('user').is_owner) return c.html(forbidden(c.get('user'), 'owner'), 403);
    const email = str((await c.req.parseBody()).email).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return teamPage(c, 'Enter a valid email.');
    const token = randomToken();
    await db.run('INSERT INTO invites (id, token_hash, email, project_id, role, invited_by, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)',
      [newId(), sha256(token), email, null, 'owner', c.get('user').id, now(), new Date(Date.now() + INVITE_DAYS * 864e5).toISOString()]);
    await logActivity(db, null, c.get('user').email, 'invite.created', { email, role: 'owner' });
    return teamPage(c, `Owner invite created for ${email}.`, `${new URL(c.req.url).origin}/invite/${token}`);
  });

  return app;
}

const notFound = (user: User) => layout({ title: 'Not found', user, body: html`<div class="card empty"><h1>Not found</h1><p>This page doesn't exist, or you don't have access to it.</p><p><a href="/">Back to projects</a></p></div>` });
const forbidden = (user: User, need: string) => layout({ title: 'No access', user, body: html`<div class="card empty"><h1>No access</h1><p>This needs the <strong>${need}</strong> role.</p><p><a href="/">Back to projects</a></p></div>` });
