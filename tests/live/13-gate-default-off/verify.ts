import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname, root = join(here, 'root');
const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
db.exec('PRAGMA query_only=ON');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
try {
  const allowed = db.prepare("SELECT stage,verdict,code,op FROM gate_decisions WHERE actor='lead'").all() as any[];
  record('the allowed lead path wrote zero gate_decisions rows', allowed.length === 0, JSON.stringify(allowed));
  const denied = db.prepare("SELECT stage,verdict,code,op FROM gate_decisions WHERE actor='worker1'").all() as any[];
  record('worker1 refused op wrote exactly one deny row with code DENIED',
    denied.length === 1 && denied[0].verdict === 'deny' && denied[0].code === 'DENIED', JSON.stringify(denied));
  const message = db.prepare("SELECT recipient FROM messages WHERE sender='lead' AND recipient='worker1'").get() as any;
  const task = db.prepare("SELECT id,state FROM tasks WHERE feature='t13'").get() as any;
  const assignment = db.prepare("SELECT assigner,assignee,state FROM assignments WHERE assignee='worker1'").get() as any;
  record('the gate was transparent on allow: message, task and assignment exist and look normal',
    Boolean(message) && Boolean(task) && assignment?.assigner === 'lead' && assignment?.state === 'assigned',
    JSON.stringify({ message, task, assignment }));
} finally { db.close(); }
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '13-gate-default-off', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
