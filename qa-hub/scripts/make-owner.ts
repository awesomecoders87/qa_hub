/**
 * Make someone a workspace owner (full access to every project, can add projects and owners),
 * from a terminal on the machine that runs the hub.
 *
 *   npx tsx scripts/make-owner.ts someone@example.com
 *
 * If the account exists it is promoted at once. If not, an owner invite link is printed
 * (works once, 7 days): the person opens it and chooses their own password.
 * Uses DATABASE_URL (or .env), defaulting to sqlite:./data/qa-hub.db, like the server.
 */
import fs from 'node:fs';
import { openDb } from '../src/db/index.ts';
import { newId, now, randomToken, sha256 } from '../src/auth.ts';

try {
  for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env */ }

const email = process.argv[2]?.trim().toLowerCase();
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
  console.error('Usage: npx tsx scripts/make-owner.ts <email>');
  process.exit(1);
}

const db = await openDb();
const log = (action: string) => db.run('INSERT INTO activity (id, project_id, actor, action, details, at) VALUES (?, NULL, ?, ?, ?, ?)',
  [newId(), 'terminal', action, JSON.stringify({ email }), now()]);
try {
  const user = await db.get<{ id: string; name: string; is_owner: number }>('SELECT id, name, is_owner FROM users WHERE email = ?', [email]);
  if (user?.is_owner) {
    console.log(`${user.name} (${email}) is already a workspace owner.`);
  } else if (user) {
    await db.run('UPDATE users SET is_owner = 1 WHERE id = ?', [user.id]);
    await log('owner.promoted');
    console.log(`${user.name} (${email}) is now a workspace owner: full access to every project.`);
  } else {
    const token = randomToken();
    await db.run('INSERT INTO invites (id, token_hash, email, project_id, role, invited_by, created_at, expires_at) VALUES (?,?,?,NULL,?,NULL,?,?)',
      [newId(), sha256(token), email, 'owner', now(), new Date(Date.now() + 7 * 864e5).toISOString()]);
    await log('invite.created');
    const port = process.env.PORT ?? '4500';
    console.log(`${email} has no account yet. Send them this owner invite link (works once, expires in 7 days):`);
    console.log(`  http://localhost:${port}/invite/${token}`);
    console.log('They open it, choose their name and password, and become a workspace owner.');
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.close();
}
