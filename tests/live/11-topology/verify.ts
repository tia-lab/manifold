import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname, root = join(here, 'root');
const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
db.exec('PRAGMA query_only=ON');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
try {
  const teams = db.prepare('SELECT template,state FROM teams').all() as any[];
  record('a hub team is active (real panes launched it)', teams.some(t => t.template === 'hub' && t.state === 'active'),
    JSON.stringify(teams));
  const a1 = db.prepare("SELECT state FROM assignments WHERE assigner='lead1'").get() as any;
  record('the converger assigner finalized its assignment',
    Boolean(a1) && ['finalized', 'completion_sent', 'completed'].includes(a1.state), 'state=' + String(a1?.state));
  const a2 = db.prepare("SELECT state FROM assignments WHERE assigner='w2'").get() as any;
  record('the non-converger finalize was denied (assignment stays reported)', a2?.state === 'reported',
    'state=' + String(a2?.state));
} finally { db.close(); }
const dir = join(root, '.pi/manifold/sessions/w2');
const log = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.jsonl'))
  .map(n => readFileSync(join(dir, n), 'utf8')).join('\n') : '';
record('the denial names the hub rule', /Hub aggregation is exclusive to the hub role/.test(log), 'w2 session log');
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '11-topology', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
