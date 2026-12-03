/**
 * Schema, written in SQL that runs unchanged on SQLite and PostgreSQL:
 * TEXT primary keys (random ids), ISO-8601 TEXT timestamps (sort correctly as text),
 * INTEGER for counts/booleans/durations, TEXT for JSON blobs.
 * Never edit a released migration: add a new one with the next version number.
 */
export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_owner INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  base_url TEXT,
  token_hash TEXT NOT NULL,
  token_hint TEXT NOT NULL,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE project_members (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (project_id, user_id)
);

CREATE TABLE invites (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT
);

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_run_id TEXT NOT NULL,
  started_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  total INTEGER NOT NULL,
  passed INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  skipped INTEGER NOT NULL,
  flaky INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL,
  status TEXT NOT NULL,
  setup_error TEXT,
  base_url TEXT,
  UNIQUE (project_id, agent_run_id)
);
CREATE INDEX runs_project_started ON runs (project_id, started_at);

CREATE TABLE test_results (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL,
  title TEXT NOT NULL,
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  status TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  error TEXT,
  signature TEXT,
  is_flaky INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX test_results_run ON test_results (run_id);
CREATE INDEX test_results_test ON test_results (project_id, test_id);

CREATE TABLE issues (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL,
  title TEXT NOT NULL,
  file TEXT NOT NULL,
  status TEXT NOT NULL,
  classification TEXT,
  last_error TEXT,
  occurrences INTEGER NOT NULL DEFAULT 0,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  resolved_at TEXT,
  assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  UNIQUE (project_id, test_id)
);
CREATE INDEX issues_project_status ON issues (project_id, status);

CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  test_id TEXT NOT NULL,
  status TEXT NOT NULL,
  mode TEXT NOT NULL,
  classification TEXT NOT NULL,
  confidence INTEGER NOT NULL,
  recommended_agent TEXT,
  recommended_score INTEGER,
  candidate_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX proposals_project ON proposals (project_id, created_at);

CREATE TABLE activity (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX activity_project_at ON activity (project_id, at)
`,
  },
  {
    version: 2,
    name: 'approvals from the browser',
    sql: `
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  proposal_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  candidate_label TEXT,
  diff_hash TEXT,
  comment TEXT,
  decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_by_email TEXT NOT NULL,
  decided_by_name TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  created_at TEXT NOT NULL,
  applied_at TEXT
);
CREATE INDEX decisions_project_status ON decisions (project_id, status, created_at);
CREATE INDEX decisions_proposal ON decisions (proposal_id);
ALTER TABLE projects ADD COLUMN min_approvals INTEGER NOT NULL DEFAULT 1;
ALTER TABLE projects ADD COLUMN approval_expire_hours INTEGER NOT NULL DEFAULT 72;
ALTER TABLE projects ADD COLUMN allow_approving_disqualified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN agent_seen_at TEXT
`,
  },
];
