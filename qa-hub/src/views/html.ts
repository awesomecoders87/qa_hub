/**
 * Tiny HTML templating with escaping by default: every ${value} is HTML-escaped unless it is
 * the result of another html`` call or raw(). Arrays are joined. null/undefined/false render empty.
 */
export class Safe { constructor(public readonly value: string) {} toString() { return this.value; } }

export const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const render = (v: unknown): string => {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Safe) return v.value;
  if (Array.isArray(v)) return v.map(render).join('');
  return escapeHtml(String(v));
};

export function html(strings: TemplateStringsArray, ...values: unknown[]): Safe {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new Safe(out);
}

export const raw = (s: string) => new Safe(s);

/** Data for charts, embedded safely as JSON (no way to break out of the script tag). */
export const jsonScript = (id: string, data: unknown) =>
  raw(`<script type="application/json" id="${escapeHtml(id)}">${JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')}</script>`);

// ── Formatting helpers ──────────────────────────────────────────────────────
export const pct = (part: number, total: number) => (total ? Math.round((part / total) * 100) : 0);

export function ago(isoTime: string | null | undefined): string {
  if (!isoTime) return 'never';
  const s = Math.max(0, (Date.now() - Date.parse(isoTime)) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)} d ago`;
  return new Date(isoTime).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const when = (isoTime: string | null | undefined) =>
  isoTime ? new Date(isoTime).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';

export function duration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

export const statusBadge = (status: string) => {
  const tone: Record<string, string> = {
    passed: 'ok', resolved: 'ok', approved: 'ok', deployed: 'ok',
    failed: 'bad', timedOut: 'bad', interrupted: 'bad', open: 'bad', error: 'bad', deploy_failed: 'bad', rejected: 'bad',
    skipped: 'muted', pending: 'warn', needs_human: 'warn', flaky: 'warn', queued: 'info', applied: 'ok', cancelled: 'muted',
    app_bug: 'bad', test_bug: 'info', environment: 'muted',
  };
  const label: Record<string, string> = { timedOut: 'timed out', needs_human: 'needs human', deploy_failed: 'deploy failed', app_bug: 'app bug', test_bug: 'test bug' };
  return html`<span class="badge badge-${tone[status] ?? 'muted'}">${label[status] ?? status}</span>`;
};
