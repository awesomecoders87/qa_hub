import crypto from 'node:crypto';
import { promisify } from 'node:util';
import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { Db } from './db/index.ts';

const scrypt = promisify(crypto.scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export const now = () => new Date().toISOString();
export const newId = () => crypto.randomUUID();
/** URL-safe random secret, e.g. for session ids, invite links and project tokens. */
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
/** Secrets (session ids, tokens, invite links) are stored only as SHA-256 hashes. */
export const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

// ── Passwords ───────────────────────────────────────────────────────────────
export async function hashPassword(pw: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [algo, saltHex, keyHex] = stored.split('$');
  if (algo !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(keyHex, 'hex');
  return expected.length === key.length && crypto.timingSafeEqual(expected, key);
}
export function passwordProblem(pw: string): string | undefined {
  if (pw.length < 10) return 'Password must be at least 10 characters.';
  if (pw.length > 200) return 'Password is too long.';
  return undefined;
}

// ── Roles ───────────────────────────────────────────────────────────────────
/** Project roles, lowest to highest. The workspace owner (users.is_owner) can do everything. */
export const ROLES = ['viewer', 'developer', 'approver', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_INFO: Record<Role, string> = {
  viewer: 'Read-only: see runs, issues and reports',
  developer: 'Viewer + assign issues (and comment, later)',
  approver: 'Developer + approve or reject AI fixes',
  admin: 'Approver + manage members, invites and the project token',
};
export const isRole = (r: unknown): r is Role => typeof r === 'string' && (ROLES as readonly string[]).includes(r);
export const roleAtLeast = (have: Role | 'owner' | undefined, need: Role) =>
  have === 'owner' || (have !== undefined && ROLES.indexOf(have) >= ROLES.indexOf(need));

// ── Sessions ────────────────────────────────────────────────────────────────
export interface User { id: string; email: string; name: string; is_owner: number }
const COOKIE = 'qahub_session';
const SESSION_DAYS = 14;

export async function startSession(c: Context, db: Db, userId: string) {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 864e5);
  await db.run('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', [sha256(token), userId, now(), expires.toISOString()]);
  await db.run('UPDATE users SET last_login_at = ? WHERE id = ?', [now(), userId]);
  setCookie(c, COOKIE, token, {
    httpOnly: true, sameSite: 'Lax', path: '/', expires,
    secure: new URL(c.req.url).protocol === 'https:',
  });
}

export async function endSession(c: Context, db: Db) {
  const token = getCookie(c, COOKIE);
  if (token) await db.run('DELETE FROM sessions WHERE id = ?', [sha256(token)]);
  deleteCookie(c, COOKIE, { path: '/' });
}

export async function currentUser(c: Context, db: Db): Promise<User | undefined> {
  const token = getCookie(c, COOKIE);
  if (!token) return undefined;
  return db.get<User>(
    `SELECT u.id, u.email, u.name, u.is_owner FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id = ? AND s.expires_at > ?`, [sha256(token), now()]);
}

/** The user's role in a project: 'owner' for the workspace owner, undefined if not a member. */
export async function projectRole(db: Db, user: User, projectId: string): Promise<Role | 'owner' | undefined> {
  if (user.is_owner) return 'owner';
  const m = await db.get<{ role: string }>('SELECT role FROM project_members WHERE project_id = ? AND user_id = ?', [projectId, user.id]);
  return m && isRole(m.role) ? m.role : undefined;
}

/**
 * Cross-site request forgery guard for form posts: the session cookie is SameSite=Lax, and
 * every state-changing request must also come from this same origin.
 */
export const sameOriginOnly: MiddlewareHandler = async (c, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !c.req.path.startsWith('/api/')) {
    if (!isSameOrigin(c)) return c.text('Forbidden (cross-site request)', 403);
  }
  await next();
};

function isSameOrigin(c: Context): boolean {
  // Modern browsers say directly whether the request came from this site.
  const site = c.req.header('sec-fetch-site');
  if (site) return site === 'same-origin';
  // Otherwise compare Origin (or Referer). "null" or anything unparsable is rejected.
  const self = new URL(c.req.url).origin;
  for (const h of [c.req.header('origin'), c.req.header('referer')]) {
    if (!h || h === 'null') continue;
    try { return new URL(h).origin === self; } catch { return false; }
  }
  return false;
}

// ── Simple in-memory login throttle ─────────────────────────────────────────
const attempts = new Map<string, { n: number; until: number }>();
export function loginThrottled(key: string): boolean {
  const a = attempts.get(key);
  return !!a && a.n >= 5 && a.until > Date.now();
}
export function loginFailed(key: string) {
  const a = attempts.get(key) ?? { n: 0, until: 0 };
  a.n = a.until > Date.now() ? a.n + 1 : 1;
  a.until = Date.now() + 15 * 60_000;
  attempts.set(key, a);
}
export const loginSucceeded = (key: string) => attempts.delete(key);
