import fs from 'node:fs';
import path from 'node:path';
import { stateDir } from './config.ts';
import type { KnowledgeStore } from './knowledge.ts';
import type { Proposal, QaConfig } from './types.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

function diffHtml(diff: string) {
  return diff.split('\n').filter((l) => !/^(={3,}|Index:)/.test(l)).map((l) => {
    const cls = l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : '';
    return `<span class="${cls}">${esc(l)}</span>`;
  }).join('\n');
}

/** Self-contained HTML dashboard: runs, proposals with side-by-side arena comparison, skills. */
export function writeReport(root: string, cfg: QaConfig, kb: KnowledgeStore, proposals: Proposal[]): string {
  const runs = kb.data.runs.slice(-20);
  const maxT = Math.max(1, ...runs.map((r) => r.passed + r.failed));
  const runBars = runs.map((r) => {
    const h = 60, tot = r.passed + r.failed, ph = (r.passed / maxT) * h, fh = (r.failed / maxT) * h;
    return `<div class="bar" title="${esc(r.at)} — ${r.passed} passed, ${r.failed} failed"><i style="height:${fh}px" class="f"></i><i style="height:${ph}px" class="p"></i><small>${tot}</small></div>`;
  }).join('');

  const statusCls: Record<string, string> = { pending: 'warn', needs_human: 'warn', approved: 'info', deployed: 'ok', rejected: 'bad', deploy_failed: 'bad' };
  const cards = proposals.slice().reverse().map((p) => `
  <section class="card">
    <header><span class="pill ${statusCls[p.status]}">${esc(p.status)}</span><b>${esc(p.id)}</b><span class="muted">${esc(p.mode)} · ${esc(p.triage.classification)} · ${esc(p.createdAt.slice(0, 16).replace('T', ' '))}</span></header>
    <div class="test">${esc(p.failure.testId)}</div>
    <p class="muted">${esc(p.triage.explanation)}</p>
    ${p.candidates.length ? `<div class="grid">${p.candidates.map((c, i) => `
      <div class="cand ${c.disqualified ? 'dq' : ''} ${i === p.recommended ? 'rec' : ''} ${i === p.chosen ? 'chosen' : ''}">
        <div class="ch"><b>${esc(c.label)} · ${esc(c.agent)}</b><span class="score">${c.disqualified ? 'DQ' : c.score}</span></div>
        <div class="muted small">${esc(c.strategy)} · ${esc(c.model)} · +${c.policy.stats.added}/-${c.policy.stats.removed} lines</div>
        ${i === p.recommended ? '<div class="tag">Recommended</div>' : ''}${i === p.chosen ? '<div class="tag ok">Approved</div>' : ''}
        <p>${esc(c.summary)}</p>
        ${c.disqualified ? `<p class="reason">${esc(c.reasons.join('; '))}</p>` : `<p class="small">Objective ${c.objectiveScore}/70 · Judge ${c.judgeScore}/30<br>${esc(c.judgeNotes)}</p>`}
        ${c.diff ? `<details><summary>Diff</summary><pre>${diffHtml(c.diff)}</pre></details>` : ''}
      </div>`).join('')}</div>` : '<p class="muted">No code change proposed — needs a human decision.</p>'}
    ${p.approvals.length ? `<p class="small">Approved by ${p.approvals.map((a) => esc(a.by)).join(', ')}</p>` : ''}
    ${p.rejection ? `<p class="small reason">Rejected by ${esc(p.rejection.by)}: ${esc(p.rejection.reason)}</p>` : ''}
    ${p.deploy ? `<p class="small">Deploy ${p.deploy.ok ? '✅' : '❌'} ${esc(p.deploy.branch)} ${esc(p.deploy.commit ?? '')}</p>` : ''}
    ${p.status === 'pending' ? `<code>qa approve ${esc(p.id)} --by &lt;you&gt;${p.recommended != null ? ` --candidate ${esc(p.candidates[p.recommended].label)}` : ''}</code>` : ''}
  </section>`).join('');

  const skills = kb.allSkills().sort((a, b) => kb.confidence(b) - kb.confidence(a)).map((s) =>
    `<tr><td><span class="pill ${s.status === 'active' ? 'ok' : s.status === 'retired' ? 'bad' : 'warn'}">${s.status}</span></td><td>${esc(s.category)}</td><td><b>${esc(s.title)}</b><br><span class="muted">${esc(s.text)}</span></td><td>${kb.confidence(s).toFixed(2)}</td><td>${s.evidence}</td></tr>`).join('');
  const modelRows = Object.entries(kb.data.models ?? {}).map(([k, v]) =>
    `<tr><td>${esc(k)}</td><td>${v.entries}</td><td>${v.wins}</td><td>${v.approvals}</td><td>${v.rejections}</td></tr>`).join('');
  const strat = Object.entries(kb.data.strategies).map(([k, v]) =>
    `<tr><td>${esc(k)}</td><td>${v.entries}</td><td>${v.wins}</td><td>${v.approvals}</td><td>${v.rejections}</td></tr>`).join('');

  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QA Agent — ${esc(cfg.name)}</title>
<style>
:root{--bg:#f7f7f5;--fg:#1d1d1b;--mut:#6b6b66;--card:#fff;--line:#e4e2dc;--ok:#1f7a4d;--bad:#b3261e;--warn:#9a6700;--info:#2456a6}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#ececea;--mut:#a3a29c;--card:#1f1f1d;--line:#34332f}}
body{margin:0;font:14px/1.5 system-ui,sans-serif;background:var(--bg);color:var(--fg)}main{max-width:1200px;margin:auto;padding:24px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 10px}.muted{color:var(--mut)}.small{font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin-bottom:14px}
.card header{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.test{font-family:ui-monospace,monospace;font-size:12px;margin:6px 0}
.pill{font-size:11px;padding:2px 8px;border-radius:99px;border:1px solid currentColor;text-transform:uppercase;letter-spacing:.03em}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}.info{color:var(--info)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:10px}
.cand{border:1px solid var(--line);border-radius:8px;padding:12px}.cand.rec{border-color:var(--info);border-width:2px}.cand.chosen{border-color:var(--ok);border-width:2px}.cand.dq{opacity:.7}
.ch{display:flex;justify-content:space-between}.score{font-weight:700;font-size:18px}.tag{display:inline-block;font-size:11px;color:var(--info);margin-right:6px}.tag.ok{color:var(--ok)}
.reason{color:var(--bad)}pre{font-size:11.5px;overflow:auto;background:var(--bg);padding:8px;border-radius:6px}pre .add{color:var(--ok)}pre .del{color:var(--bad)}pre .hunk{color:var(--info)}
code{font-size:12px;background:var(--bg);padding:4px 8px;border-radius:6px;display:inline-block}
table{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px}td,th{padding:8px 10px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}
.bars{display:flex;gap:6px;align-items:flex-end;height:90px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px}
.bar{display:flex;flex-direction:column;align-items:center;justify-content:flex-end;width:22px}.bar i{display:block;width:16px}.bar .p{background:var(--ok)}.bar .f{background:var(--bad)}.bar small{font-size:10px;color:var(--mut)}
</style></head><body><main>
<h1>QA Agent — ${esc(cfg.name)}</h1><div class="muted">Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} · ${proposals.length} proposals · ${kb.allSkills().filter((s) => s.status === 'active').length} active skills</div>
<h2>Recent runs <span class="muted small">(green passed, red failed)</span></h2><div class="bars">${runBars || '<span class="muted">No runs yet</span>'}</div>
<h2>Proposals</h2>${cards || '<p class="muted">None yet.</p>'}
<h2>Learned skills</h2><table><tr><th>Status</th><th>Category</th><th>Lesson</th><th>Confidence</th><th>Evidence</th></tr>${skills || '<tr><td colspan=5 class="muted">Nothing learned yet.</td></tr>'}</table>
<h2>Strategy track record</h2><table><tr><th>Strategy</th><th>Entries</th><th>Arena wins</th><th>Approved</th><th>Rejected</th></tr>${strat}</table>
<h2>Model track record</h2><table><tr><th>Model</th><th>Entries</th><th>Arena wins</th><th>Approved</th><th>Rejected</th></tr>${modelRows || '<tr><td colspan=5 class="muted">No data yet.</td></tr>'}</table>
</main></body></html>`;
  const file = path.join(stateDir(root), 'report.html');
  fs.writeFileSync(file, html);
  return file;
}
