import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { secureHeaders } from 'hono/secure-headers';
import { openDb } from './db/index.ts';
import { currentUser, sameOriginOnly, type User } from './auth.ts';
import { ingestApi } from './ingest.ts';
import { authRoutes } from './web-auth.ts';
import { projectRoutes } from './web-projects.ts';

loadDotEnv();
const db = await openDb();
const app = new Hono();

app.use('*', secureHeaders({
  referrerPolicy: 'same-origin',
  contentSecurityPolicy: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com'],
    styleSrc: ["'self'", "'unsafe-inline'"],
    imgSrc: ["'self'", 'data:'],
    connectSrc: ["'self'"],
    frameAncestors: ["'none'"],
    formAction: ["'self'"],
  },
}));
app.use('*', sameOriginOnly);

app.get('/healthz', async (c) => c.json({ ok: true, db: db.kind }));
app.route('/api/v1', ingestApi(db));
app.route('/', authRoutes(db));

// Everything below needs a logged-in user.
const web = new Hono<{ Variables: { user: User } }>();
web.use('*', async (c, next) => {
  const user = await currentUser(c, db);
  if (!user) {
    const anyUser = await db.get('SELECT id FROM users LIMIT 1');
    if (!anyUser) return c.redirect('/setup');
    return c.redirect(`/login?next=${encodeURIComponent(new URL(c.req.url).pathname)}`);
  }
  c.set('user', user);
  await next();
});
web.route('/', projectRoutes(db));
app.route('/', web);

app.onError((err, c) => {
  console.error(err);
  return c.text('Something went wrong. The error was logged on the server.', 500);
});

const port = Number(process.env.PORT ?? 4500);
const hostname = process.env.HOST ?? '127.0.0.1';
serve({ fetch: app.fetch, port, hostname }, () => {
  console.log(`QA Hub running at http://${hostname === '0.0.0.0' ? 'localhost' : hostname}:${port}  (database: ${db.kind})`);
});

const shutdown = async () => { await db.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/** Minimal .env loader (KEY=value lines); real environment variables win. */
function loadDotEnv() {
  try {
    const text = (process.getBuiltinModule('node:fs') as typeof import('node:fs')).readFileSync('.env', 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
      if (m && !line.trim().startsWith('#') && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env file: fine */ }
}
