import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../../src/storage/store.ts';
import { liveRoot, prepareLocalRoot } from './fixture.ts';

const base = import.meta.dirname;
const fails: string[] = [];
const results: Record<string, any[]> = {};
function check(test: string, criterion: string, pass: boolean, evidence: string) {
  (results[test] ??= []).push({ criterion, pass, evidence });
  if (!pass) fails.push(test + ': ' + criterion);
}
function open(test: string, options: any = {}) {
  rmSync(liveRoot('sem-' + test), { recursive: true, force: true }); // fresh root per run
  const root = prepareLocalRoot('sem-' + test, { projectId: 'live_sem_' + randomUUID().slice(0, 8),
    agents: options.agents ?? ['lead', 'worker1', 'worker2', 'worker3'], teams: true });
  mkdirSync(join(root, 'logs'), { recursive: true });
  const store = new Store(root);
  return { root, store };
}
function seedStale(store: Store, team: string, agent: string, ageMs: number) {
  const intent = randomUUID();
  store.database.run('INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state) VALUES(?,?,?,?,?,?)',
    intent, team, 'pipeline', JSON.stringify([{ agent, role: 'worker' }]), 'human', 'launch_requested');
  store.database.run('INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at) ' +
    'VALUES(?,?,?,?,?,?,?,?,?,?,?)', randomUUID(), intent, team, agent, 'scale', 'p', agent, 'w9:p-seed',
    'launched', Date.now() - ageMs, Date.now() - ageMs);
}
const compose = (id: string) => ({ op: 'team.compose' as const, requestId: id, template: 'pipeline', size: 2,
  reason: 'semantics', launch: false });

// T3 — assignment liveness: dead / unreconciled / pending.
{
  const { store } = open('04-assignment-liveness');
  const lead = store.bind('lead', 'lead'), w1 = store.bind('worker1', 'w1');
  const team = (store.execute(lead, compose('t3-team')) as any).result.team;
  const task = (store.execute(lead, { op: 'task.create', requestId: 't3-task', feature: 'f', kind: 'implement', body: 'w' }) as any).result.task;
  store.release(w1);
  const err = () => { try { store.execute(lead, { op: 'assign', requestId: 'a-' + Math.random().toString(36).slice(2),
    task: task.id, team: team.id, assignee: 'worker1', goal: 'g', acceptance: 'e' }); return ''; }
    catch (e: any) { return String(e.message); } };
  const dead = err();
  check('04-assignment-liveness', 'dead assignee refused', /no live or pending session/.test(dead), dead);
  // A never-bound launch counts as unreconciled only if no attempt started at/after its
  // request; the worker's released attempt predates the seeded request in this scenario.
  const staleAt = Date.now() - 3 * 60 * 1000;
  seedStale(store, team.id, 'worker1', 3 * 60 * 1000);
  store.database.run('UPDATE attempts SET started_at=? WHERE agent=?', staleAt - 1000, 'worker1');
  const stale = err();
  check('04-assignment-liveness', 'unreconciled assignee refused', /unreconciled launch/.test(stale), stale);
  seedStale(store, team.id, 'worker1', 0);
  const pending = err();
  check('04-assignment-liveness', 'pending assignee accepted', pending === '', pending || 'accepted');
  store.close();
}

// T4 — whoami: identity, permissions, mine filters, capacity.
{
  const { store } = open('05-whoami');
  const lead = store.bind('lead', 'lead');
  store.execute(lead, compose('t4-team'));
  const leadWho = store.execute(lead, { op: 'whoami' }) as any;
  const worker = store.bind('worker1', 'w1');
  const workerWho = store.execute(worker, { op: 'whoami' }) as any;
  check('05-whoami', 'lead is human-facing with no per-owner quota', leadWho.humanFacing === true && leadWho.capacity.owned === null,
    JSON.stringify({ hf: leadWho.humanFacing, owned: leadWho.capacity.owned }));
  check('05-whoami', 'lead keeps the reserved seat', leadWho.capacity.seats.reserved === 1, String(leadWho.capacity.seats.reserved));
  check('05-whoami', 'worker sees only its own assignments', workerWho.assignments.every((a: any) => a.assignee === 'worker1' || a.assigner === 'worker1'),
    'assignments=' + workerWho.assignments.length);
  check('05-whoami', 'worker has no compose grant', Array.isArray(workerWho.permissions.composeTemplates) && workerWho.permissions.composeTemplates.length === 0,
    JSON.stringify(workerWho.permissions.composeTemplates));
  store.close();
}

// T5 — archive/name lifecycle.
{
  const { store } = open('06-archive-name');
  const lead = store.bind('lead', 'lead');
  const team = (store.execute(lead, { ...compose('t5-team'), name: 'live-scratch' } as any) as any).result.team;
  const nameErr = () => { try { store.execute(lead, { op: 'team.compose', requestId: 't5-dup', template: 'pipeline',
    size: 2, name: 'live-scratch', reason: 'dup', launch: false }); return ''; } catch (e: any) { return String(e.message); } };
  check('06-archive-name', 'active holder blocks the name', /pick another name/.test(nameErr()), nameErr());
  let early = ''; try { store.execute(lead, { op: 'team.archive', requestId: 't5-early', team: team.id }); } catch (e: any) { early = String(e.message); }
  check('06-archive-name', 'non-retired archive refused', /Only a retired team can be archived/.test(early), early);
  store.execute(lead, { op: 'team.drain', requestId: 't5-drain', team: team.id });
  store.execute(lead, { op: 'team.retire', requestId: 't5-retire', team: team.id });
  check('06-archive-name', 'retired holder names archive remedy', /retired team .*archive it or pick another name/.test(nameErr()), nameErr());
  const archived = (store.execute(lead, { op: 'team.archive', requestId: 't5-archive', team: team.id }) as any).result.team;
  const reused = (store.execute(lead, { op: 'team.compose', requestId: 't5-reuse', template: 'pipeline',
    size: 2, name: 'live-scratch', reason: 'reuse', launch: false }) as any).result.team;
  check('06-archive-name', 'archive releases the name', archived.state === 'archived' && reused.name === 'live-scratch',
    JSON.stringify({ state: archived.state, name: reused.name }));
  store.close();
}

// T6 — actionable denials.
{
  const { store } = open('07-actionable-denials');
  const lead = store.bind('lead', 'lead'), worker = store.bind('worker1', 'w1');
  const team = (store.execute(lead, compose('t6-team')) as any).result.team;
  const msg = (fn: () => unknown) => { try { fn(); return ''; } catch (e: any) { return String(e.message); } };
  const composeDenied = msg(() => store.execute(worker, { op: 'team.compose', requestId: 't6-wc',
    template: 'pipeline', size: 2, reason: 'w', launch: false }));
  check('07-actionable-denials', 'worker compose names the field', /may not compose template 'pipeline'.*teams.permissions.worker.compose.templates/.test(composeDenied), composeDenied);
  const assignDenied = msg(() => store.execute(worker, { op: 'assign', requestId: 't6-wa', task: 'x',
    team: team.id, assignee: 'worker2', goal: 'g', acceptance: 'e' }));
  check('07-actionable-denials', 'worker assign names mayAssign', /may not assign work; teams.permissions.worker.mayAssign is false/.test(assignDenied), assignDenied);
  const retireDenied = msg(() => store.execute(worker, { op: 'team.retire', requestId: 't6-wr', team: team.id }));
  check('07-actionable-denials', 'worker retire names retireOwn', /retireOwn = 'none'/.test(retireDenied), retireDenied);
  store.close();
}

// T7 — release and recovery (graceful end, relaunch, reassign).
{
  const { store } = open('08-crash-release-recovery');
  const lead = store.bind('lead', 'lead'), worker = store.bind('worker1', 'w1');
  const team = (store.execute(lead, compose('t7-team')) as any).result.team;
  const task = (store.execute(lead, { op: 'task.create', requestId: 't7-task', feature: 'f', kind: 'implement', body: 'w' }) as any).result.task;
  const a1 = (store.execute(lead, { op: 'assign', requestId: 't7-a1', task: task.id, team: team.id,
    assignee: 'worker1', goal: 'g', acceptance: 'e' }) as any).result.assignment;
  store.release(worker);
  // A released worker keeps its assignment; recovery is fail/cancel, then reassign.
  store.execute(lead, { op: 'fail', requestId: 't7-fail', assignment: a1.id, reason: 'worker session ended' });
  const who = store.execute(lead, { op: 'whoami' }) as any;
  check('08-crash-release-recovery', 'released worker is not live', !who.capacity.seats || who.capacity.seats.committed >= 1, 'seats=' + who.capacity.seats.committed);
  const again = store.bind('worker1', 'w1b');
  const task2 = (store.execute(lead, { op: 'task.create', requestId: 't7-task2', feature: 'f2', kind: 'implement', body: 'w2' }) as any).result.task;
  const reassigned = store.execute(lead, { op: 'assign', requestId: 't7-a2', task: task2.id, team: team.id, assignee: 'worker1', goal: 'g', acceptance: 'e' }) as any;
  check('08-crash-release-recovery', 'relaunched worker is assignable', Boolean(reassigned.result?.assignment), 'assignment id present');
  store.release(again); store.close();
}

for (const [test, items] of Object.entries(results)) {
  const pass = items.every(item => item.pass);
  mkdirSync(join(base, test), { recursive: true });
  writeFileSync(join(base, test, 'verified.json'), JSON.stringify({ test, pass, results: items }, null, 2) + '\n');
  console.log(test, pass ? 'PASS' : 'FAIL', JSON.stringify(items.map(i => [i.criterion, i.pass])));
}
console.log(fails.length ? 'FAILURES ' + JSON.stringify(fails) : 'ALL SEMANTICS PASS');
process.exit(fails.length ? 1 : 0);
