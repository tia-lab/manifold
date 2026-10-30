import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname, root = join(here, 'root');
const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
db.exec('PRAGMA query_only=ON');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
try {
  const generation = Number((db.prepare('SELECT MAX(generation) AS n FROM policy_revisions').get() as any).n);
  const revision = db.prepare('SELECT generation,at,reason FROM policy_revisions WHERE generation=?').get(generation) as any;
  const fences = db.prepare('SELECT agent,scope,classification FROM policy_fences WHERE generation=? ORDER BY agent').all(generation) as any[];
  record('the additive rebind fenced only the added agent',
    fences.length === 1 && fences[0].agent === 'spare' && fences[0].classification === 'additive',
    JSON.stringify({ generation, revision, fences }));
  const unaffected = db.prepare("SELECT agent FROM policy_fences WHERE generation=? AND agent IN ('lead1','w1','w2')").all(generation) as any[];
  record('no existing live session was fenced',
    unaffected.length === 0, JSON.stringify(unaffected));
  const at = Number(revision?.at ?? 0);
  const phases = db.prepare("SELECT a.assignee, p.phase, p.at FROM assignment_phases p" +
    " JOIN assignments a ON a.id=p.assignment WHERE p.phase='reported' AND p.at>? ORDER BY a.assignee").all(at) as any[];
  record('w1 and w2 kept authority after the rebind and reported without a restart',
    ['w1', 'w2'].every(agent => phases.some(p => p.assignee === agent)),
    JSON.stringify({ rebindAt: at, phases }));
  const states = db.prepare("SELECT assignee,state FROM assignments WHERE assignee IN ('w1','w2')").all() as any[];
  record('both post-rebind reports moved their assignments out of assigned',
    ['w1', 'w2'].every(agent => states.some(s => s.assignee === agent && s.state === 'reported')),
    JSON.stringify(states));
  const grant = db.prepare("SELECT agent,capability,revoked_at FROM member_grants WHERE agent='w2'").get() as any;
  record('the live member grant for w2 exists and is active',
    grant?.agent === 'w2' && grant?.capability === 'mayAssign' && grant?.revoked_at === null, JSON.stringify(grant));
  const granted = db.prepare("SELECT assigner,assignee,state FROM assignments WHERE assigner='w2'").get() as any;
  record('the granted capability took effect: w2 owns an assignment row',
    granted?.assigner === 'w2' && granted?.assignee === 'w1', JSON.stringify(granted));
} finally { db.close(); }
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '14-scoped-rebind-and-grant', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
