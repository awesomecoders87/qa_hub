/** Login, logout, first-time setup and invite acceptance. */
import { Hono } from 'hono';
import type { Db } from './db/index.ts';
import {
  currentUser, endSession, hashPassword, loginFailed, loginSucceeded, loginThrottled, newId, now,
  passwordProblem, sha256, startSession, verifyPassword, type User,
} from './auth.ts';
import { html, type Safe } from './views/html.ts';
import { layout } from './views/layout.ts';
import { logActivity } from './ingest.ts';

/** Only allow redirects to paths on this site after login. */
const safeNext = (n: unknown) => (typeof n === 'string' && /^\/(?!\/)/.test(n) ? n : '/');
const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const normEmail = (e: string) => e.trim().toLowerCase();
const emailOk = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;

const authPage = (title: string, body: ReturnType<typeof html>) =>
  layout({ title, body: html`<div class="auth"><div class="card">${body}</div></div>` });

const notice = (msg?: string | Safe, tone = 'bad') => (msg ? html`<div class="notice ${tone}">${msg}</div>` : '');

export function authRoutes(db: Db) {
  const app = new Hono();
  const userCount = async () => Number((await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users'))?.n ?? 0);

  // ── First-time setup: create the workspace owner (only while there are no users) ──
  const setupForm = (error?: string, v: { name?: string; email?: string } = {}) => authPage('Set up QA Hub', html`
    <h1>Welcome to QA Hub</h1>
    <p class="sub" style="margin-bottom:16px">Create the owner account. The owner can add projects and invite the team.</p>
    ${notice(error)}
    <form class="stack" method="post" action="/setup">
      <label>Your name <input name="name" required maxlength="100" value="${v.name ?? ''}" autocomplete="name"></label>
      <label>Email <input name="email" type="email" required value="${v.email ?? ''}" autocomplete="email"></label>
      <label>Password <input name="password" type="password" required minlength="10" autocomplete="new-password"></label>
      <button type="submit">Create owner account</button>
    </form>`);

  app.get('/setup', async (c) => ((await userCount()) ? c.redirect('/login') : c.html(setupForm())));
  app.post('/setup', async (c) => {
    if (await userCount()) return c.redirect('/login');
    const f = await c.req.parseBody();
    const name = str(f.name), email = normEmail(str(f.email)), password = String(f.password ?? '');
    const problem = !name ? 'Enter your name.' : !emailOk(email) ? 'Enter a valid email.' : passwordProblem(password);
    if (problem) return c.html(setupForm(problem, { name, email }), 400);
    const id = newId();
    await db.run('INSERT INTO users (id, email, name, password_hash, is_owner, created_at) VALUES (?,?,?,?,1,?)', [id, email, name, await hashPassword(password), now()]);
    await logActivity(db, null, email, 'owner.created', {});
    await startSession(c, db, id);
    return c.redirect('/');
  });

  // ── Login / logout ──
  const loginForm = (error?: string, email = '', next = '/') => authPage('Log in', html`
    <h1>Log in to QA Hub</h1>
    <p class="sub" style="margin-bottom:16px">Test results and AI fixes for all your projects.</p>
    ${notice(error)}
    <form class="stack" method="post" action="/login">
      <input type="hidden" name="next" value="${next}">
      <label>Email <input name="email" type="email" required value="${email}" autocomplete="email" autofocus></label>
      <label>Password <input name="password" type="password" required autocomplete="current-password"></label>
      <button type="submit">Log in</button>
    </form>
    ${regEnabled() ? html`<p class="small muted" style="margin-bottom:0">No account yet? <a href="/register">Register</a></p>` : ''}`);

  app.get('/login', async (c) => {
    if (!(await userCount())) return c.redirect('/setup');
    if (await currentUser(c, db)) return c.redirect('/');
    return c.html(loginForm(undefined, '', safeNext(c.req.query('next'))));
  });
  app.post('/login', async (c) => {
    const f = await c.req.parseBody();
    const email = normEmail(str(f.email)), next = safeNext(f.next);
    const key = email || 'unknown';
    if (loginThrottled(key)) return c.html(loginForm('Too many failed attempts. Try again in 15 minutes.', email, next), 429);
    const u = await db.get<{ id: string; password_hash: string }>('SELECT id, password_hash FROM users WHERE email = ?', [email]);
    if (!u || !(await verifyPassword(String(f.password ?? ''), u.password_hash))) {
      loginFailed(key);
      return c.html(loginForm('Wrong email or password.', email, next), 401);
    }
    loginSucceeded(key);
    await startSession(c, db, u.id);
    return c.redirect(next);
  });
  app.post('/logout', async (c) => { await endSession(c, db); return c.redirect('/login'); });

  // ── Self-registration ──
  // REGISTRATION=open (default) | off | a comma-separated list of allowed email domains.
  // A registered account sees nothing until an owner or project admin adds it to a project.
  const regSetting = () => (process.env.REGISTRATION ?? 'open').trim().toLowerCase();
  const regEnabled = () => regSetting() !== 'off';
  const allowedDomains = () => (['open', 'off', ''].includes(regSetting()) ? null : regSetting().split(/[\s,]+/).filter(Boolean).map((d) => d.replace(/^@/, '')));
  const domainProblem = (email: string) => {
    const d = allowedDomains();
    return d && !d.includes(email.split('@')[1] ?? '') ? `Registration is limited to ${d.map((x) => '@' + x).join(', ')} email addresses.` : undefined;
  };
  // At most 10 registrations per hour from one address (stops scripted sign-up floods).
  const regHits = new Map<string, number[]>();
  const regLimited = (ip: string) => {
    const recent = (regHits.get(ip) ?? []).filter((t) => t > Date.now() - 3600_000);
    regHits.set(ip, recent);
    return recent.length >= 10;
  };
  const clientIp = (c: any) => String(c.env?.incoming?.socket?.remoteAddress ?? 'unknown');

  const registerForm = (error?: string | Safe, v: { name?: string; email?: string } = {}) => {
    const d = allowedDomains();
    return authPage('Register', html`
    <h1>Create your account</h1>
    <p class="sub" style="margin-bottom:16px">After you register, an owner or project admin adds you to the projects you work on.${d ? html` Use your ${d.map((x) => '@' + x).join(' or ')} email.` : ''}</p>
    ${notice(error)}
    <form class="stack" method="post" action="/register">
      <label>Your name <input name="name" required maxlength="100" value="${v.name ?? ''}" autocomplete="name" autofocus></label>
      <label>Email <input name="email" type="email" required maxlength="200" value="${v.email ?? ''}" autocomplete="email"></label>
      <label>Password <span class="muted small" style="font-weight:400">at least 10 characters</span>
        <input name="password" type="password" required minlength="10" autocomplete="new-password"></label>
      <label>Confirm password <input name="confirm" type="password" required minlength="10" autocomplete="new-password"></label>
      <button type="submit">Create account</button>
    </form>
    <p class="small muted" style="margin-bottom:0">Already have an account? <a href="/login">Log in</a></p>`);
  };
  const regClosed = () => authPage('Register', html`<h1>Registration is closed</h1>
    <p class="sub">Ask an owner or project admin to invite you.</p><p><a href="/login">Log in</a></p>`);

  app.get('/register', async (c) => {
    if (!(await userCount())) return c.redirect('/setup');
    if (await currentUser(c, db)) return c.redirect('/');
    return regEnabled() ? c.html(registerForm()) : c.html(regClosed(), 404);
  });
  app.post('/register', async (c) => {
    if (!(await userCount())) return c.redirect('/setup');
    if (!regEnabled()) return c.html(regClosed(), 404);
    const ip = clientIp(c);
    if (regLimited(ip)) return c.html(registerForm('Too many new accounts from this computer. Try again in an hour.'), 429);
    const f = await c.req.parseBody();
    const name = str(f.name).slice(0, 100), email = normEmail(str(f.email)), password = String(f.password ?? '');
    const problem = !name ? 'Enter your name.' : !emailOk(email) ? 'Enter a valid email.' : domainProblem(email)
      ?? passwordProblem(password) ?? (password !== String(f.confirm ?? '') ? 'The two passwords are different.' : undefined);
    if (problem) return c.html(registerForm(problem, { name, email }), 400);
    if (await db.get('SELECT id FROM users WHERE email = ?', [email])) {
      return c.html(registerForm(html`An account with this email already exists. <a href="/login">Log in</a> instead.`, { name, email }), 409);
    }
    const id = newId();
    await db.run('INSERT INTO users (id, email, name, password_hash, is_owner, created_at) VALUES (?,?,?,?,0,?)', [id, email, name, await hashPassword(password), now()]);
    regHits.get(ip)!.push(Date.now());
    await logActivity(db, null, email, 'user.registered', { name });
    await startSession(c, db, id);
    return c.redirect('/');
  });

  // ── Invites ──
  type Invite = { id: string; email: string; project_id: string | null; role: string; expires_at: string; accepted_at: string | null; project_name: string | null };
  const findInvite = (token: string) => db.get<Invite>(
    `SELECT i.id, i.email, i.project_id, i.role, i.expires_at, i.accepted_at, p.name AS project_name
     FROM invites i LEFT JOIN projects p ON p.id = i.project_id WHERE i.token_hash = ?`, [sha256(token)]);
  const what = (i: Invite) => (i.project_id ? html`<strong>${i.role}</strong> on <strong>${i.project_name}</strong>` : html`<strong>workspace owner</strong>`);

  async function accept(user: User, inv: Invite) {
    await db.tx(async (t) => {
      if (inv.project_id) {
        await t.run('DELETE FROM project_members WHERE project_id = ? AND user_id = ?', [inv.project_id, user.id]);
        await t.run('INSERT INTO project_members (project_id, user_id, role, added_at) VALUES (?,?,?,?)', [inv.project_id, user.id, inv.role, now()]);
      } else {
        await t.run('UPDATE users SET is_owner = 1 WHERE id = ?', [user.id]);
      }
      await t.run('UPDATE invites SET accepted_at = ? WHERE id = ?', [now(), inv.id]);
    });
    await logActivity(db, inv.project_id, user.email, 'invite.accepted', { role: inv.role });
  }

  app.get('/invite/:token', async (c) => {
    const token = c.req.param('token');
    const inv = await findInvite(token);
    if (!inv || inv.accepted_at || inv.expires_at < now()) {
      return c.html(authPage('Invite', html`<h1>Invite not valid</h1><p class="sub">This invite link has expired or was already used. Ask your admin for a new one.</p>`), 404);
    }
    const me = await currentUser(c, db);
    const existing = await db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', [inv.email]);
    if (me) {
      if (me.email !== inv.email) {
        return c.html(authPage('Invite', html`<h1>Wrong account</h1><p class="sub">This invite is for <strong>${inv.email}</strong>, but you are logged in as ${me.email}. Log out and open the link again.</p>`), 403);
      }
      return c.html(authPage('Invite', html`
        <h1>Join as ${what(inv)}?</h1>
        <form class="stack" method="post" action="/invite/${token}"><button type="submit">Accept invite</button></form>`));
    }
    if (existing) {
      return c.html(authPage('Invite', html`
        <h1>You're invited</h1>
        <p class="sub">You were invited as ${what(inv)}. You already have an account: log in, then open this link again.</p>
        <p><a class="btn" href="/login?next=${encodeURIComponent('/invite/' + token)}">Log in</a></p>`));
    }
    return c.html(inviteSignup(token, inv));
  });

  const inviteSignup = (token: string, inv: Invite, error?: string, name = '') => authPage('Join QA Hub', html`
    <h1>Join QA Hub</h1>
    <p class="sub" style="margin-bottom:16px">You were invited as ${what(inv)}.</p>
    ${notice(error)}
    <form class="stack" method="post" action="/invite/${token}">
      <label>Email <input value="${inv.email}" disabled></label>
      <label>Your name <input name="name" required maxlength="100" value="${name}" autocomplete="name"></label>
      <label>Choose a password <input name="password" type="password" required minlength="10" autocomplete="new-password"></label>
      <button type="submit">Create account and join</button>
    </form>`);

  app.post('/invite/:token', async (c) => {
    const token = c.req.param('token');
    const inv = await findInvite(token);
    if (!inv || inv.accepted_at || inv.expires_at < now()) return c.redirect(`/invite/${token}`);
    const me = await currentUser(c, db);
    if (me) {
      if (me.email !== inv.email) return c.redirect(`/invite/${token}`);
      await accept(me, inv);
      return c.redirect(inv.project_id ? `/` : '/team');
    }
    if (await db.get('SELECT id FROM users WHERE email = ?', [inv.email])) return c.redirect(`/invite/${token}`);
    const f = await c.req.parseBody();
    const name = str(f.name), password = String(f.password ?? '');
    const problem = !name ? 'Enter your name.' : passwordProblem(password);
    if (problem) return c.html(inviteSignup(token, inv, problem, name), 400);
    const user: User = { id: newId(), email: inv.email, name, is_owner: 0 };
    await db.run('INSERT INTO users (id, email, name, password_hash, is_owner, created_at) VALUES (?,?,?,?,0,?)', [user.id, user.email, name, await hashPassword(password), now()]);
    await accept(user, inv);
    await startSession(c, db, user.id);
    return c.redirect('/');
  });

  return app;
}
