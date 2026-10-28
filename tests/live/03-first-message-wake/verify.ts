import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname;
const root = join(here, 'root');
const state = join(root, '.pi/manifold/state/manifold.sqlite');
const marker = 'LIVE-T2-GOAL-7421';
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
const db = new DatabaseSync(state, {});  // SELECT-only; read-only handles miss live WAL frames
try {
  const rows = db.prepare("SELECT * FROM messages WHERE body LIKE ?").all('%' + marker + '%') as any[];
  record('exactly one goal message row', rows.length === 1, 'rows=' + rows.length);
  const row = rows[0];
  record('message published to the broker', row ? Number(row.published_at ?? 0) > 0 : false,
    'published_at=' + String(row?.published_at));
  record('message observed by the recipient pump', row ? Number(row.observed_at ?? 0) > 0 : false,
    'observed_at=' + String(row?.observed_at));
  record('message processed after resume', row ? Number(row.processed_at ?? 0) > 0 : false,
    'processed_at=' + String(row?.processed_at));
  // An ACK is an `operations` row by the recipient; the sender's own send also stores message_id.
  const acks = row ? (db.prepare("SELECT * FROM operations WHERE message_id=? AND actor<>?").all(row.id, row.sender) as any[]) : [];
  record('exactly one ACK for the exact id', acks.length === 1, 'acks=' + acks.length);
  const paused = existsSync(join(root, 'logs/paused.json'))
    ? JSON.parse(readFileSync(join(root, 'logs/paused.json'), 'utf8')) as any : null;
  record('paused window: published but not processed, no ACK',
    Boolean(paused) && paused.published > 0 && paused.processed === 0 && paused.acks === 0,
    JSON.stringify(paused));
} finally { db.close(); }
const sessions = join(root, '.pi/manifold/sessions/worker1');
const logs = existsSync(sessions)
  ? (await import('node:fs')).readdirSync(sessions).filter(name => name.endsWith('.jsonl'))
  : [];
const text = logs.map(name => readFileSync(join(sessions, name), 'utf8')).join('\n');
record('worker session log contains the goal body and its ACK', text.includes(marker) && /"op"\s*:\s*"ack"/.test(text),
  'session files=' + logs.length);
const pass = results.every(entry => entry.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '03-first-message-wake', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
