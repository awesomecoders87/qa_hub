import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { stateDir } from './config.ts';
import { now, sha } from './util.ts';

/**
 * Append-only, hash-chained audit log (.qa-agent/audit.jsonl). Each entry embeds the hash of
 * the previous one, so any edit or deletion of history is detectable with `qa audit --verify`.
 */
export interface AuditEntry { ts: string; actor: string; action: string; details: unknown; prev: string; hash: string }

const file = (root: string) => path.join(stateDir(root), 'audit.jsonl');

function entries(root: string): AuditEntry[] {
  if (!fs.existsSync(file(root))) return [];
  return fs.readFileSync(file(root), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

export function audit(root: string, action: string, details: unknown, actor = 'qa-agent') {
  fs.mkdirSync(stateDir(root), { recursive: true });
  const all = entries(root);
  const prev = all.length ? all[all.length - 1].hash : 'GENESIS';
  const base = { ts: now(), actor, host: os.hostname(), action, details, prev };
  const hash = sha(JSON.stringify(base));
  fs.appendFileSync(file(root), JSON.stringify({ ...base, hash }) + '\n');
}

export function verifyAudit(root: string): { ok: boolean; count: number; brokenAt?: number } {
  const all = entries(root);
  let prev = 'GENESIS';
  for (let i = 0; i < all.length; i++) {
    const { hash, ...base } = all[i];
    if (base.prev !== prev || sha(JSON.stringify(base)) !== hash) return { ok: false, count: all.length, brokenAt: i + 1 };
    prev = hash;
  }
  return { ok: true, count: all.length };
}

export const readAudit = entries;
