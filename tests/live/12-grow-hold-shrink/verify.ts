import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname, root = join(here, 'root');
const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
db.exec('PRAGMA query_only=ON');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
try {
  const team = db.prepare("SELECT id,template,state FROM teams WHERE template='crew'").get() as any;
  record('growth: a crew team was composed and reached retired', team?.state === 'retired', 'state=' + String(team?.state));
  const members = db.prepare('SELECT agent,left_at FROM team_members WHERE team=?').all(team.id) as any[];
  record('the crew had three members; the killed worker left',
    members.length === 3 && members.some(m => m.agent === 'w1' && m.left_at !== null), JSON.stringify(members));
  const events = db.prepare('SELECT event FROM teams_history').all() as any[];
  const names = events.map(e => e.event);
  record('history records the grow, the shrink and the close',
    ['created', 'scale_remove', 'drained', 'retired'].every(e => names.includes(e)), JSON.stringify(names));
  const assignments = db.prepare('SELECT assignee,state FROM assignments').all() as any[];
  record('the hold: w1 assignment cancelled and recovery reassigned to w2',
    assignments.some(a => a.assignee === 'w1' && a.state === 'cancelled') &&
    assignments.some(a => a.assignee === 'w2' && a.state === 'cancelled'), JSON.stringify(assignments));
  const live = Number((db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL').get() as any).n);
  record('no live attempt remains after cleanup', live === 0, 'live=' + live);
} finally { db.close(); }
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '12-grow-hold-shrink', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
