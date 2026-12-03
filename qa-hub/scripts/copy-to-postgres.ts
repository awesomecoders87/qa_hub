/**
 * Copy every QA Hub table from one database to another, for moving from SQLite to PostgreSQL:
 *
 *   npx tsx scripts/copy-to-postgres.ts sqlite:./data/qa-hub.db postgres://qahub:PASSWORD@localhost:5432/qahub
 *
 * The target must be empty (a fresh database); its tables are created automatically. Users,
 * passwords, sessions, projects, tokens, runs, issues, proposals and activity all come across,
 * so nobody has to sign up again and agents keep their tokens.
 */
import { openDb } from '../src/db/index.ts';

const [from, to] = process.argv.slice(2);
if (!from || !to) {
  console.error('Usage: npx tsx scripts/copy-to-postgres.ts <from-url> <to-url>');
  process.exit(1);
}

// Parents before children, so foreign keys are satisfied.
const TABLES = ['users', 'sessions', 'projects', 'project_members', 'invites', 'runs', 'test_results', 'issues', 'proposals', 'decisions', 'activity'];

const src = await openDb(from);
const dst = await openDb(to);
for (const t of TABLES) {
  const n = Number((await dst.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))?.n ?? 0);
  if (n) { console.error(`Target table "${t}" is not empty (${n} rows). Use a fresh database.`); process.exit(1); }
}
await dst.tx(async (d) => {
  for (const t of TABLES) {
    const rows = await src.all(`SELECT * FROM ${t}`);
    if (rows.length) {
      const cols = Object.keys(rows[0]);
      const sql = `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      for (const row of rows) await d.run(sql, cols.map((c) => (row[c] === undefined ? null : row[c])));
    }
    console.log(`${t.padEnd(16)} ${rows.length} rows`);
  }
});
await src.close();
await dst.close();
console.log('Done. Set DATABASE_URL to the new database and restart QA Hub.');
