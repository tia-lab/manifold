import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname, root = join(here, 'root');
const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
db.exec('PRAGMA query_only=ON');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
// The pane prints tool results, so a result object can be found by walking the session JSONL and
// parsing every string that looks like JSON (this covers both escaped text and details values).
const payloads = (agent: string, predicate: (value: any) => boolean): any[] => {
  const dir = join(root, '.pi/manifold/sessions', agent);
  const found: any[] = [];
  if (!existsSync(dir)) return found;
  const visit = (value: any): void => {
    if (typeof value === 'string') {
      if (!value.includes('"ok"')) return;
      try { const parsed = JSON.parse(value); if (predicate(parsed)) found.push(parsed); } catch { /* not JSON */ }
      return;
    }
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (value && typeof value === 'object') for (const item of Object.values(value)) visit(item);
  };
  for (const name of readdirSync(dir).filter(n => n.endsWith('.jsonl')))
    for (const line of readFileSync(join(dir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { visit(JSON.parse(line)); } catch { /* partial line */ }
    }
  return found;
};
try {
  const rooms = db.prepare('SELECT id FROM rooms').all() as any[];
  const room = String(rooms[0]?.id ?? '');
  const durable = db.prepare('SELECT seq,id,sender,body FROM room_messages WHERE room=? ORDER BY seq').all(room) as any[];
  const cursor = db.prepare("SELECT seq FROM room_cursors WHERE room=? AND agent='w1'").get(room) as any;
  record('w1 durable cursor reached the newest message it read',
    durable.length > 0 && Number(cursor?.seq) === Number(durable[durable.length - 1].seq),
    JSON.stringify({ room, cursor, newest: durable[durable.length - 1]?.seq }));
  const digests = payloads('w1', value => Array.isArray(value?.participants) && Array.isArray(value?.recent)
    && Number.isFinite(value?.messageCount));
  const digest = digests[digests.length - 1];
  const bodies = new Set(durable.map(row => String(row.body)));
  const bounded = Array.isArray(digest?.recent) && digest.recent.length <= 10 &&
    digest.recent.every((item: any) => typeof item.preview === 'string' && item.preview.length <= 120 &&
      [...bodies].some(body => body.startsWith(item.preview)));
  record('the printed digest is faithful and bounded',
    Boolean(digest) && digest.messageCount === durable.length && Number(digest.unread) === 0 &&
      digest.participants.includes('lead1') && bounded,
    JSON.stringify(digest ?? 'no digest found in the w1 session log'));
  const reads = payloads('w1', value => value?.ok === true && Array.isArray(value?.items)
    && (value.items.length === 0 || typeof value.items[0] === 'object'));
  const full = reads.filter(read => read.items.length === 0 || 'body' in read.items[0]);
  const projected = reads.filter(read => read.items.length > 0 && !('body' in read.items[0]));
  const fullRead = full[full.length - 1];
  record('nothing is hidden: the full read returned every durable message with its body',
    durable.length > 0 && fullRead.items.length === durable.length &&
      fullRead.items.every((item: any) => 'body' in item),
    JSON.stringify({ durable: durable.length, fullRead: fullRead?.items?.length }));
  record('the projected read omitted bodies and the second unreadOnly read returned nothing new',
    projected.length > 0 && projected.every(read => read.items.every((item: any) => !('body' in item))) &&
      reads.some(read => read.items.length === 0),
    JSON.stringify({ projected: projected.length, reads: reads.length }));
} finally { db.close(); }
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '16-efficient-rooms', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
