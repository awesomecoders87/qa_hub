import { html, raw, type Safe } from './html.ts';
import type { User } from '../auth.ts';

const CHART_JS = 'https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js';

const CSS = `
:root {
  --bg: #f6f7f9; --surface: #ffffff; --surface-2: #f0f2f5; --border: #e2e5ea;
  --text: #161a22; --muted: #5d6675; --accent: #3355d1; --accent-text: #ffffff;
  --ok: #1f8a4c; --bad: #c8372d; --warn: #b26a00; --info: #2f6fb3; --neutral: #8a93a3;
  --ok-bg: #e5f4ea; --bad-bg: #fbe9e7; --warn-bg: #fdf1dc; --info-bg: #e5eef9; --muted-bg: #eef0f3;
  --shadow: 0 1px 2px rgba(16,24,40,.06);
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #0f1218; --surface: #161b23; --surface-2: #1d232d; --border: #2a313d;
    --text: #e7eaf0; --muted: #9aa3b2; --accent: #7b96ff; --accent-text: #0f1218;
    --ok: #4cc27c; --bad: #ff7b6e; --warn: #f0b04a; --info: #6aa8ec; --neutral: #7d8696;
    --ok-bg: #16301f; --bad-bg: #3a1d1a; --warn-bg: #3a2b12; --info-bg: #162a40; --muted-bg: #232a35;
    --shadow: none; color-scheme: dark;
  }
}
* { box-sizing: border-box; }
html, body { margin: 0; }
body { background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
a { color: var(--accent); text-decoration: none; } a:hover { text-decoration: underline; }
code, pre { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 13px; }
pre { background: var(--surface-2); border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; margin: 8px 0 0; }
h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 17px; margin: 0 0 12px; } h3 { font-size: 15px; margin: 0 0 8px; }
.topbar { display: flex; align-items: center; gap: 16px; padding: 12px 24px; background: var(--surface); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.brand { font-weight: 700; color: var(--text); display: flex; align-items: center; gap: 8px; }
.brand-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent); }
.topbar nav { display: flex; gap: 16px; flex: 1; flex-wrap: wrap; }
.topbar nav a { color: var(--muted); } .topbar nav a.active { color: var(--text); font-weight: 600; }
.user { color: var(--muted); font-size: 14px; display: flex; gap: 12px; align-items: center; }
main { max-width: 1200px; margin: 0 auto; padding: 24px; }
.crumbs { color: var(--muted); font-size: 14px; margin-bottom: 8px; }
.page-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; margin-bottom: 20px; flex-wrap: wrap; }
.sub { color: var(--muted); margin: 0; }
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); margin-bottom: 20px; overflow-x: auto; }
.tabs a { padding: 8px 14px; color: var(--muted); border-bottom: 2px solid transparent; white-space: nowrap; }
.tabs a.active { color: var(--text); border-color: var(--accent); font-weight: 600; }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px; box-shadow: var(--shadow); }
.grid { display: grid; gap: 16px; }
.kpis { grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); margin-bottom: 16px; }
.kpi .label { color: var(--muted); font-size: 13px; } .kpi .value { font-size: 28px; font-weight: 700; margin-top: 2px; } .kpi .hint { color: var(--muted); font-size: 13px; }
.two { grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); margin-bottom: 16px; }
.projects { grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }
.project-card { display: block; color: var(--text); } .project-card:hover { text-decoration: none; border-color: var(--accent); }
.project-card .row { display: flex; justify-content: space-between; color: var(--muted); font-size: 14px; margin-top: 6px; }
.big { font-size: 30px; font-weight: 700; }
.chart-box { position: relative; height: 260px; } .chart-box.small { height: 70px; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
th { text-align: left; color: var(--muted); font-weight: 600; padding: 8px; border-bottom: 1px solid var(--border); white-space: nowrap; }
td { padding: 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
tr:last-child td { border-bottom: none; }
.table-wrap { overflow-x: auto; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); } .small { font-size: 13px; }
.badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; white-space: nowrap; }
.badge-ok { background: var(--ok-bg); color: var(--ok); } .badge-bad { background: var(--bad-bg); color: var(--bad); }
.badge-warn { background: var(--warn-bg); color: var(--warn); } .badge-info { background: var(--info-bg); color: var(--info); }
.badge-muted { background: var(--muted-bg); color: var(--muted); }
.strip { display: flex; gap: 3px; flex-wrap: wrap; } .strip span { width: 12px; height: 22px; border-radius: 3px; background: var(--muted-bg); }
.strip .s-passed { background: var(--ok); } .strip .s-failed, .strip .s-timedOut, .strip .s-interrupted { background: var(--bad); } .strip .s-skipped { background: var(--neutral); }
form.stack { display: grid; gap: 12px; } label { display: grid; gap: 4px; font-size: 14px; font-weight: 600; }
input, select { font: inherit; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border); background: var(--surface); color: var(--text); width: 100%; }
.inline { display: flex; gap: 8px; align-items: end; flex-wrap: wrap; } .inline label { flex: 1; min-width: 160px; }
button, .btn { font: inherit; font-weight: 600; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--accent); background: var(--accent); color: var(--accent-text); cursor: pointer; display: inline-block; }
button.secondary, .btn.secondary { background: transparent; color: var(--accent); }
button.danger { background: transparent; border-color: var(--bad); color: var(--bad); }
button.link { background: none; border: none; color: var(--muted); padding: 0; font-weight: 400; }
.auth { max-width: 400px; margin: 8vh auto; }
.notice { padding: 12px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 14px; }
.notice.ok { background: var(--ok-bg); color: var(--ok); } .notice.bad { background: var(--bad-bg); color: var(--bad); } .notice.info { background: var(--info-bg); color: var(--info); }
.copy { display: flex; gap: 8px; } .copy input { font-family: ui-monospace, Consolas, monospace; font-size: 13px; }
details summary { cursor: pointer; color: var(--accent); font-size: 13px; }
.empty { text-align: center; padding: 40px 16px; color: var(--muted); }
.filters { display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
.filters a { padding: 4px 12px; border-radius: 999px; border: 1px solid var(--border); color: var(--muted); font-size: 13px; }
.filters a.active { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
@media (max-width: 640px) { main { padding: 16px; } .topbar { padding: 12px 16px; } .kpi .value { font-size: 24px; } }
`;

/** Renders Chart.js charts from <canvas data-chart="id"> + a JSON script with that id. */
const CHART_BOOT = `
(function () {
  if (!window.Chart) return;
  var css = getComputedStyle(document.documentElement);
  var v = function (n) { return css.getPropertyValue(n).trim(); };
  var colors = { passed: v('--ok'), failed: v('--bad'), skipped: v('--neutral'), flaky: v('--warn'), accent: v('--accent') };
  Chart.defaults.color = v('--muted');
  Chart.defaults.borderColor = v('--border');
  Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
  document.querySelectorAll('canvas[data-chart]').forEach(function (el) {
    var src = document.getElementById(el.dataset.chart);
    if (!src) return;
    var spec = JSON.parse(src.textContent);
    spec.data.datasets.forEach(function (d) {
      if (d.colorKey) { d.backgroundColor = colors[d.colorKey]; d.borderColor = colors[d.colorKey]; }
      if (d.colorKeys) { d.backgroundColor = d.colorKeys.map(function (k) { return colors[k]; }); d.borderColor = v('--surface'); }
    });
    spec.options = spec.options || {};
    spec.options.maintainAspectRatio = false;
    if (spec.clickUrls) {
      spec.options.onClick = function (_e, items) { if (items[0]) location.href = spec.clickUrls[items[0].index]; };
      spec.options.onHover = function (e, items) { e.native.target.style.cursor = items[0] ? 'pointer' : 'default'; };
    }
    new Chart(el, spec);
  });
})();
`;

export interface LayoutOpts { title: string; user?: User; active?: 'projects' | 'team'; body: Safe; charts?: boolean }

export function layout(o: LayoutOpts): string {
  return '<!doctype html>' + html`
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${o.title} · QA Hub</title>
  <style>${raw(CSS)}</style>
</head>
<body>
  ${o.user ? html`
  <header class="topbar">
    <a class="brand" href="/"><span class="brand-dot"></span>QA Hub</a>
    <nav>
      <a href="/" class="${o.active === 'projects' ? 'active' : ''}">Projects</a>
      ${o.user.is_owner ? html`<a href="/team" class="${o.active === 'team' ? 'active' : ''}">Team</a>` : ''}
    </nav>
    <div class="user">
      <span>${o.user.name}${o.user.is_owner ? ' (owner)' : ''}</span>
      <form method="post" action="/logout"><button class="link" type="submit">Log out</button></form>
    </div>
  </header>` : ''}
  <main>${o.body}</main>
  ${o.charts ? html`<script src="${CHART_JS}"></script><script>${raw(CHART_BOOT)}</script>` : ''}
</body>
</html>`.value;
}
