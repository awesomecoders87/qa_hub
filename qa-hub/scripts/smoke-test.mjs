#!/usr/bin/env node
/**
 * End-to-end smoke test for a FRESH QA Hub (empty database), over HTTP:
 * setup → login → create project → ingest runs/proposals → every page renders →
 * invites and roles → permission and security checks.
 *
 *   PORT=4501 DATABASE_URL=sqlite:./data/smoke-test.db npm start     (in another terminal)
 *   node scripts/smoke-test.mjs http://localhost:4501
 *
 * Generated test credentials are written to data/smoke-test-credentials.json.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

const BASE = (process.argv[2] ?? 'http://localhost:4501').replace(/\/$/, '');
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? '✔' : '✘'} ${what}`); if (!ok) failures++; };

class Browser {
  cookie = '';
  async req(path, { method = 'GET', form, headers = {}, origin = BASE } = {}) {
    const h = { ...headers };
    if (this.cookie) h.cookie = this.cookie;
    if (method !== 'GET' && origin) h.origin = origin;
    let body;
    if (form) { body = new URLSearchParams(form).toString(); h['content-type'] = 'application/x-www-form-urlencoded'; }
    const res = await fetch(BASE + path, { method, headers: h, body, redirect: 'manual' });
    const set = res.headers.get('set-cookie');
    if (set) {
      const m = set.match(/qahub_session=([^;]*)/);
      if (m) this.cookie = m[1] ? `qahub_session=${m[1]}` : '';
    }
    return { status: res.status, location: res.headers.get('location'), text: await res.text() };
  }
}

const pw = () => crypto.randomBytes(12).toString('base64url');
const creds = { owner: { email: 'owner@qa-hub.test', password: pw() }, viewer: { email: 'viewer@qa-hub.test', password: pw() } };
fs.mkdirSync('data', { recursive: true });
fs.writeFileSync('data/smoke-test-credentials.json', JSON.stringify(creds, null, 2));

const owner = new Browser();
// 1. Setup + login
let r = await owner.req('/');
check(r.status === 302 && r.location === '/setup', 'fresh hub redirects to /setup');
r = await owner.req('/setup', { method: 'POST', form: { name: 'Test Owner', ...creds.owner } });
check(r.status === 302 && owner.cookie, 'owner account created and logged in');
r = await owner.req('/setup', { method: 'POST', form: { name: 'Second', email: 'x@y.z', password: pw() } });
check(r.status === 302 && r.location === '/login', 'setup is closed once an owner exists');
r = await new Browser().req('/login', { method: 'POST', form: { email: creds.owner.email, password: 'wrong-password' } });
check(r.status === 401, 'wrong password is rejected');

// 2. Security
r = await owner.req('/projects/new', { method: 'POST', form: { name: 'Evil', slug: 'evil' }, origin: 'https://evil.example' });
check(r.status === 403, 'cross-site form post is blocked');
r = await owner.req('/projects/new', { method: 'POST', form: { name: 'Evil', slug: 'evil' }, origin: null, headers: { 'sec-fetch-site': 'cross-site' } });
check(r.status === 403, 'post marked cross-site by the browser is blocked');
r = await new Browser().req('/login', { method: 'POST', form: { email: creds.owner.email, password: creds.owner.password }, origin: 'null', headers: { 'sec-fetch-site': 'same-origin' } });
check(r.status === 302, 'browser login with Origin "null" but same-origin fetch works');
r = await new Browser().req('/p/relaya');
check(r.status === 302 && r.location?.startsWith('/login'), 'logged-out user is sent to login');
r = await fetch(BASE + '/api/v1/runs', { method: 'POST', headers: { authorization: 'Bearer nope' }, body: '{}' });
check(r.status === 401, 'ingest API rejects a bad token');

// 3. Project
r = await owner.req('/projects/new', { method: 'POST', form: { name: 'Relaya website', slug: 'relaya', base_url: 'https://voiceagent.thevistiq.com' } });
const token = r.text.match(/qa_proj_[A-Za-z0-9_-]+/)?.[0];
check(r.status === 200 && !!token, 'project created and token shown once');
const api = (path, body) => fetch(BASE + '/api/v1' + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (x) => ({ status: x.status, json: await x.json() }));

// 4. Ingest: run 1 (2 fail), run 2 (one fixed → resolved), resend run 2 (idempotent)
const t = (id, status, error) => ({ id: `qa/tests/a.spec.ts › ${id}`, title: id, file: 'qa/tests/a.spec.ts', line: 1, status, durationMs: 1200, error });
let a = await api('/runs', { run: { runId: 'r1', startedAt: '2026-12-01T10:00:00Z', results: [t('login works', 'passed'), t('title ok', 'failed', 'Error: expected title'), t('price', 'failed', 'Error: hidden')] } });
check(a.status === 200 && a.json.issues.opened === 2, 'run 1 ingested, 2 issues opened');
a = await api('/runs', { run: { runId: 'r2', startedAt: '2026-12-02T10:00:00Z', results: [t('login works', 'passed'), t('title ok', 'failed', 'Error: expected title'), t('price', 'passed')] }, flakyTests: [] });
check(a.json.issues.resolved === 1, 'run 2: fixed test resolves its issue');
a = await api('/runs', { run: { runId: 'r2', startedAt: '2026-12-02T10:00:00Z', results: [t('login works', 'passed'), t('title ok', 'failed', 'Error: expected title'), t('price', 'passed')] } });
check(a.json.issues.opened === 0 && a.json.issues.resolved === 0, 're-sending a run does not double-count');
a = await api('/proposals', { proposals: [{ id: 'P-1', createdAt: '2026-12-02T11:00:00Z', status: 'pending', mode: 'arena', failure: { testId: 'qa/tests/a.spec.ts › title ok', error: 'Error: expected title' },
  triage: { classification: 'app_bug', confidence: 0.9, explanation: 'Title is generic' }, candidates: [{ label: 'A', agent: 'surgeon', strategy: 'surgeon', model: 'x', summary: 'fix', score: 80, objectiveScore: 70, judgeScore: 90, diff: '+ <title>Log in</title>', reasons: [] }], recommended: 0, approvals: [] }] });
check(a.status === 200 && a.json.saved === 1, 'proposal ingested');

// 5. Every page renders
const runId = (await owner.req('/p/relaya/runs')).text.match(/\/p\/relaya\/runs\/([0-9a-f-]{36})/)?.[1];
const issueId = (await owner.req('/p/relaya/issues?status=all')).text.match(/\/p\/relaya\/issues\/([0-9a-f-]{36})/)?.[1];
for (const path of ['/', '/p/relaya', '/p/relaya/runs', `/p/relaya/runs/${runId}`, `/p/relaya/runs/${runId}?show=failed`, '/p/relaya/issues', `/p/relaya/issues/${issueId}`,
  '/p/relaya/proposals', '/p/relaya/proposals/P-1', '/p/relaya/activity', '/p/relaya/settings', '/team']) {
  r = await owner.req(path);
  check(r.status === 200 && !/Something went wrong/.test(r.text), `page renders: ${path}`);
}
check((await owner.req('/p/relaya')).text.includes('app bug'), 'issue shows the AI triage (app bug)');

// 6. Invite a viewer and check permissions
r = await owner.req('/p/relaya/invites', { method: 'POST', form: { email: creds.viewer.email, role: 'viewer' } });
const link = r.text.match(/\/invite\/[A-Za-z0-9_-]+/)?.[0];
check(!!link, 'invite link created');
const viewer = new Browser();
r = await viewer.req(link, { method: 'POST', form: { name: 'Test Viewer', password: creds.viewer.password } });
check(r.status === 302 && viewer.cookie, 'viewer accepted the invite');
r = await viewer.req(link);
check(r.status === 404, 'invite link works only once');
check((await viewer.req('/p/relaya')).status === 200, 'viewer can see the project');
check((await viewer.req('/p/relaya/settings')).status === 403, 'viewer cannot open settings');
check((await viewer.req('/team')).status === 403, 'viewer cannot open the team page');
r = await viewer.req(`/p/relaya/issues/${issueId}/assign`, { method: 'POST', form: { user_id: '' } });
check(r.status === 403, 'viewer cannot assign issues');
check((await viewer.req('/projects/new', { method: 'POST', form: { name: 'X', slug: 'xx' } })).status === 403, 'viewer cannot create projects');

// 7. Decisions from the browser → agent API
const apiGet = (path) => fetch(BASE + '/api/v1' + path, { headers: { authorization: `Bearer ${token}` } }).then(async (x) => ({ status: x.status, json: await x.json() }));
const cand = (label, extra = {}) => ({ label, agent: 'surgeon', strategy: 'surgeon', model: 'x', summary: 'fix', score: 80, objectiveScore: 70, judgeScore: 90, diff: '+ fix', diffHash: `hash-${label}`, reasons: [], ...extra });
a = await api('/proposals', { policy: { minApprovals: 1, expireHours: 72, allowApprovingDisqualified: false }, proposals: [{ id: 'P-2', createdAt: new Date().toISOString(), status: 'pending', mode: 'arena',
  failure: { testId: 'qa/tests/a.spec.ts › title ok', error: 'Error: expected title' }, triage: { classification: 'app_bug', confidence: 0.9, explanation: 'x' },
  candidates: [cand('A'), cand('B', { disqualified: true, reasons: ['broke another test'] })], recommended: 0, approvals: [] }] });
check(a.json.saved === 1, 'fresh proposal with policy ingested');
r = await viewer.req('/p/relaya/proposals/P-2/approve', { method: 'POST', form: { candidate: 'A' } });
check(r.status === 403, 'viewer cannot approve');
check(!(await viewer.req('/p/relaya/proposals/P-2')).text.includes('action="/p/relaya/proposals/P-2/approve"'), 'viewer sees no approve form');
r = await owner.req('/p/relaya/proposals/P-2');
check(r.text.includes('action="/p/relaya/proposals/P-2/approve"'), 'owner sees the approve form');
r = await owner.req('/p/relaya/proposals/P-2/approve', { method: 'POST', form: { candidate: 'B' } });
check(r.status === 400 && r.text.includes('disqualified'), 'disqualified candidate cannot be approved');
r = await owner.req('/p/relaya/proposals/P-2/approve', { method: 'POST', form: { candidate: 'A' }, origin: 'https://evil.example' });
check(r.status === 403, 'cross-site approval is blocked');
r = await owner.req('/p/relaya/proposals/P-2/approve', { method: 'POST', form: { candidate: 'A', comment: 'looks right', and_deploy: '1' } });
check(r.status === 302 && r.location?.includes('queued=approve'), 'owner approves candidate A (and requests deploy)');
r = await owner.req('/p/relaya/proposals/P-2/approve', { method: 'POST', form: { candidate: 'A' } });
check(r.status === 400 && r.text.includes('already approved'), 'same person cannot approve twice');
r = await owner.req('/p/relaya/proposals/P-2/reject', { method: 'POST', form: { reason: 'no' } });
check(r.status === 400, 'reject needs a real reason');
check((await owner.req('/p/relaya/proposals/P-2')).text.includes('Waiting for the agent'), 'queued decisions are shown');
a = await apiGet('/decisions');
const [dApprove, dDeploy] = a.json.decisions ?? [];
check(a.status === 200 && dApprove?.kind === 'approve' && dApprove.diff_hash === 'hash-A' && dDeploy?.kind === 'deploy', 'agent API lists approve (with diff hash) then deploy');
a = await api(`/decisions/${dApprove.id}/result`, { ok: true, message: 'Approved candidate A', proposal: { id: 'P-2', createdAt: new Date().toISOString(), status: 'approved', mode: 'arena',
  failure: { testId: 'qa/tests/a.spec.ts › title ok', error: 'e' }, triage: { classification: 'app_bug', confidence: 0.9 }, candidates: [cand('A')], recommended: 0, chosen: 0,
  approvals: [{ by: creds.owner.email, at: new Date().toISOString() }] } });
check(a.status === 200, 'agent reports the approval result');
a = await api(`/decisions/${dApprove.id}/result`, { ok: true });
check(a.status === 404, 'a decision can only be reported once');
r = await owner.req('/p/relaya/proposals/P-2');
check(r.text.includes('applied') && r.text.includes('badge-ok">approved'), 'proposal page shows applied decision and approved status');
r = await owner.req(`/p/relaya/proposals/P-2/decisions/${dDeploy.id}/cancel`, { method: 'POST' });
check(r.status === 302 && (await apiGet('/decisions')).json.decisions.length === 0, 'queued deploy can be withdrawn');

// 8. Self-registration
const reg = new Browser();
const regPw = pw();
r = await reg.req('/login');
check(r.text.includes('href="/register"'), 'login page links to register');
check((await reg.req('/register')).status === 200, 'register page renders');
r = await reg.req('/register', { method: 'POST', form: { name: 'New Dev', email: 'newdev@qa-hub.test', password: regPw, confirm: regPw + 'x' } });
check(r.status === 400 && r.text.includes('different'), 'mismatched passwords are rejected');
r = await reg.req('/register', { method: 'POST', form: { name: 'New Dev', email: 'newdev@qa-hub.test', password: 'short', confirm: 'short' } });
check(r.status === 400, 'short password is rejected');
r = await reg.req('/register', { method: 'POST', form: { name: 'Dup', email: creds.owner.email.toUpperCase(), password: regPw, confirm: regPw } });
check(r.status === 409, 'existing email cannot register again');
r = await reg.req('/register', { method: 'POST', form: { name: 'Evil', email: 'evil@qa-hub.test', password: regPw, confirm: regPw }, origin: 'https://evil.example' });
check(r.status === 403, 'cross-site registration is blocked');
r = await reg.req('/register', { method: 'POST', form: { name: 'New Dev', email: 'NewDev@qa-hub.test', password: regPw, confirm: regPw } });
check(r.status === 302 && reg.cookie, 'new user registers and is logged in');
r = await reg.req('/');
check(r.text.includes('not in any project') && !r.text.includes('Relaya website'), 'registered user sees no projects');
check((await reg.req('/p/relaya')).status === 404, 'registered user cannot open a project');
check((await reg.req('/projects/new', { method: 'POST', form: { name: 'X', slug: 'xx' } })).status === 403, 'registered user cannot create projects');
r = await owner.req('/p/relaya/invites', { method: 'POST', form: { email: 'newdev@qa-hub.test', role: 'developer' } });
check(r.text.includes('was added as developer') && !r.text.includes('/invite/'), 'admin adds the registered user directly (no link)');
check((await reg.req('/p/relaya')).status === 200, 'added user can now open the project');
const fresh = new Browser();
check((await fresh.req('/login', { method: 'POST', form: { email: 'newdev@qa-hub.test', password: regPw } })).status === 302, 'registered user can log in');

// 9. Token rotation invalidates the old token
await owner.req('/p/relaya/token', { method: 'POST' });
a = await api('/runs', { run: { runId: 'r3', startedAt: '2026-12-03T10:00:00Z', results: [] } });
check(a.status === 401, 'old token stops working after rotation');

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed');
process.exit(failures ? 1 : 0);
