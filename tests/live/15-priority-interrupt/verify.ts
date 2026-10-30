import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname, root = join(here, 'root');
const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
db.exec('PRAGMA query_only=ON');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
try {
  const audits = db.prepare('SELECT sender,recipient,message,reason FROM priority_sends ORDER BY seq').all() as any[];
  record('exactly one priority audit row: lead1 -> w1 with its mandatory reason',
    audits.length === 1 && audits[0].sender === 'lead1' && audits[0].recipient === 'w1' &&
      String(audits[0].reason ?? '').length > 0, JSON.stringify(audits));
  const message = db.prepare('SELECT id,recipient,priority,processed_at FROM messages WHERE id=?')
    .get(String(audits[0]?.message ?? '')) as any;
  record('the audited message is the delivered w1 row and carries priority=1',
    message?.recipient === 'w1' && Number(message?.priority) === 1, JSON.stringify(message));
  const normal = db.prepare("SELECT priority FROM messages WHERE sender='lead1' AND recipient='w1' AND body LIKE 'this one is ordinary mail%'").get() as any;
  record('ordinary mail stays unflagged: only the priority send is marked and audited',
    Number(normal?.priority) === 0, JSON.stringify(normal));
  const fromWorker2 = db.prepare("SELECT COUNT(*) AS n FROM priority_sends WHERE sender='w2'").get() as any;
  const deniedRow = db.prepare("SELECT COUNT(*) AS n FROM gate_decisions WHERE actor='w2' AND verdict='deny'").get() as any;
  record('w2 wrote no priority row; its refusal was recorded as a deny',
    Number(fromWorker2?.n) === 0 && Number(deniedRow?.n) === 1, JSON.stringify({ fromWorker2, deniedRow }));
} finally { db.close(); }
const dir = join(root, '.pi/manifold/sessions/w2');
const log = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.jsonl'))
  .map(n => readFileSync(join(dir, n), 'utf8')).join('\n') : '';
record('w2 session log shows the DENIED naming canInterrupt',
  /DENIED/.test(log) && /canInterrupt/.test(log), 'w2 session log');
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '15-priority-interrupt', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
