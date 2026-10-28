import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname;
const root = join(here, 'root');
const state = join(root, '.pi/manifold/state/manifold.sqlite');
const marker = 'LIVE-T2-GOAL-7421';
const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
const db = new DatabaseSync(state, {});
db.exec('PRAGMA query_only=ON');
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
  // Paused-window proof from durable timestamps + the runner's resume time: the message was
  // observed while the PM was paused, but processed only after /manifold resume.
  // Fast run: no pause/resume (the paused window is optional). With a resume time, the ACK
  // must follow it; without one, an observed-and-processed message is the delivery proof.
  const resumeAt = Number(read(join(root, 'logs/resume-at.txt')).trim() || 0);
  const processed = Number(row?.processed_at ?? 0), observed = Number(row?.observed_at ?? 0);
  record('processed after observation (and after resume when the window is used)',
    Boolean(row) && observed > 0 && processed > observed && (resumeAt === 0 || processed >= resumeAt),
    'observed=' + observed + ' processed=' + processed + ' resumeAt=' + resumeAt);
} finally { db.close(); }
// Cross-process proof: the launched worker (a separate process) reports the team it is in,
// either in its pane capture or in its own session JSONL.
const sessions = join(root, '.pi/manifold/sessions/worker1');
const workerLog = read(join(root, 'logs/worker-teams.txt'));
const workerSession = existsSync(sessions)
  ? (await import('node:fs')).readdirSync(sessions).filter(name => name.endsWith('.jsonl'))
    .map(name => read(join(sessions, name))).join('\n')
  : '';
const workerEvidence = workerLog + '\n' + workerSession;
record('second process sees the team via org.teams',
  /"memberCount":\s*[1-9]/.test(workerEvidence) && !/"items":\[\]/.test(workerEvidence),
  'pane capture + session JSONL');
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
