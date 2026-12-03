/**
 * Set a new password for a QA Hub user, from a terminal on the machine that runs the hub.
 * (There is no "forgot password" email yet; anyone who can run this already has the database.)
 *
 *   npx tsx scripts/reset-password.ts --list              show the accounts (email, name, owner?)
 *   npx tsx scripts/reset-password.ts you@example.com     asks for the new password twice (hidden)
 *
 * Uses DATABASE_URL (or .env), defaulting to sqlite:./data/qa-hub.db, like the server.
 * Signs the user out everywhere. If five wrong attempts locked the login, restart the hub
 * (or wait 15 minutes).
 */
import fs from 'node:fs';
import readline from 'node:readline';
import { openDb } from '../src/db/index.ts';
import { hashPassword, passwordProblem } from '../src/auth.ts';

try {
  for (const line of fs.readFileSync('.env', 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch { /* no .env */ }

let pipedLines: Promise<string[]> | undefined; // used by ask() when input is piped
const arg = process.argv[2]?.trim();
if (!arg) {
  console.error('Usage: npx tsx scripts/reset-password.ts <email>   |   --list');
  process.exit(1);
}

const db = await openDb();
try {
  if (arg === '--list') {
    const users = await db.all<{ email: string; name: string; is_owner: number; last_login_at: string | null }>(
      'SELECT email, name, is_owner, last_login_at FROM users ORDER BY created_at');
    if (!users.length) console.log('No accounts yet: open the hub and create the owner at /setup.');
    for (const u of users) console.log(`${u.email}  (${u.name}${u.is_owner ? ', owner' : ''}; last login: ${u.last_login_at ?? 'never'})`);
  } else {
    const user = await db.get<{ id: string; email: string }>('SELECT id, email FROM users WHERE lower(email) = lower(?)', [arg]);
    if (!user) throw new Error(`No account with email ${arg}. Run with --list to see the accounts.`);
    const pw = await ask(`New password for ${user.email}: `);
    const problem = passwordProblem(pw);
    if (problem) throw new Error(problem);
    if ((await ask('Type it again: ')) !== pw) throw new Error('The two passwords are different. Nothing changed.');
    await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [await hashPassword(pw), user.id]);
    await db.run('DELETE FROM sessions WHERE user_id = ?', [user.id]);
    await db.run('INSERT INTO activity (id, project_id, actor, action, details, at) VALUES (?, NULL, ?, ?, ?, ?)',
      [crypto.randomUUID(), 'terminal', 'user.password_reset', JSON.stringify({ email: user.email }), new Date().toISOString()]);
    console.log(`Password changed for ${user.email}. Log in at the hub with the new password.`);
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
} finally {
  await db.close();
}

/** Read a line without echoing it (falls back to plain stdin when not a terminal, e.g. in tests). */
function ask(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    process.stdout.write(prompt + '\n');
    pipedLines ??= new Promise((resolve) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (d) => (buf += d));
      process.stdin.on('end', () => resolve(buf.split(/\r?\n/)));
    });
    return pipedLines.then((lines) => lines.shift() ?? '');
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let muted = false;
    (rl as any)._writeToOutput = (s: string) => { if (!muted) process.stdout.write(s); };
    rl.question(prompt, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
    muted = true;
  });
}
