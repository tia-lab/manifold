import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname, root = join(here, 'root');
const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
db.exec('PRAGMA query_only=ON');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
const all = (sql: string, ...args: any[]) => db.prepare(sql).all(...args) as any[];
try {
  const teams = all("SELECT id,name,template FROM teams WHERE template='crew'");
  record('two crew teams composed', teams.length === 2, JSON.stringify(teams.map(t => t.name)));
  const members = new Map(teams.map(t => [t.id, all('SELECT agent,role,left_at FROM team_members WHERE team=?', t.id)]));
  const sizes = [...members.values()].map(rows => rows.filter(r => r.left_at === null).length).sort();
  record('team sizes are 2 and 3 after the shrink', JSON.stringify(sizes) === JSON.stringify([2, 3]), 'sizes=' + JSON.stringify(sizes));
  const created = Number((db.prepare("SELECT COUNT(*) AS n FROM teams_history WHERE event='created'").get() as any).n);
  const added = Number((db.prepare("SELECT COUNT(*) AS n FROM teams_history WHERE event='scale_add'").get() as any).n);
  const removed = Number((db.prepare("SELECT COUNT(*) AS n FROM teams_history WHERE event='scale_remove'").get() as any).n);
  record('history records the grow and the shrink', created >= 2 && added >= 1 && removed === 1,
    'created=' + created + ' scale_add=' + added + ' scale_remove=' + removed);
  const left = [...members.values()].flat().filter(row => row.left_at !== null);
  record('the removed member is marked left', left.length === 1, 'left=' + left.map(r => r.agent).join(','));
  const launches = Number((db.prepare('SELECT COUNT(*) AS n FROM launches').get() as any).n);
  record('scale-add launched a pane (>=4 launches)', launches >= 4, 'launches=' + launches);
  const live = Number((db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE ended_at IS NULL').get() as any).n);
  record('no live attempt remains after cleanup', live === 0, 'live=' + live);
} finally { db.close(); }
const sessions = join(root, '.pi/manifold/sessions/lead');
const leadLog = existsSync(sessions)
  ? readdirSync(sessions).filter(n => n.endsWith('.jsonl')).map(n => readFileSync(join(sessions, n), 'utf8')).join('\n') : '';
record('the cap refusal is recorded', /slot is full|Too many team members|LIMIT/.test(leadLog), 'lead session log');
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '09-elastic-workflow', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
