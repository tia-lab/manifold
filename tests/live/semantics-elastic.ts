import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Store } from '../../src/storage/store.ts';
import { seatAgents } from '../../src/storage/seats.ts';
import { liveRoot, prepareLocalRoot } from './fixture.ts';
import type { Launcher, LaunchInput, PaneProvider, SessionTerminator } from '../../src/types/org.ts';

const base = import.meta.dirname;
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });

class Panes implements PaneProvider {
  calls = 0;
  provide() { this.calls += 1; return { pane: 'w9:p' + (200 + this.calls), tab: 'w9:t' + (200 + this.calls) }; }
  renameTab() { /* unused */ }
}
class Launch implements Launcher {
  launch(input: LaunchInput) { return { name: input.name, pane: input.pane ?? '', status: 'idle' }; }
}
class Terminator implements SessionTerminator { close() { /* unused */ } }

function open(name: string, options: any, launched = false) {
  rmSync(liveRoot(name), { recursive: true, force: true });
  const root = prepareLocalRoot(name, { projectId: 'live_el_' + randomUUID().slice(0, 8), teams: true, ...options });
  mkdirSync(join(root, 'logs'), { recursive: true });
  const store = launched
    ? new Store(root, { launcher: new Launch(), paneProvider: new Panes(), terminator: new Terminator() })
    : new Store(root);
  return { root, store };
}
const compose = (id: string, size = 2, launch = false) => ({ op: 'team.compose' as const, requestId: id,
  template: 'crew', size, reason: 'elastic semantics', launch });
const err = (fn: () => unknown) => { try { fn(); return ''; } catch (e: any) { return String(e.message); } };

// A) per-owner quota: a delegate PM composes to its quota, the next is refused.
{
  const { store } = open('10-quota', { agents: ['lead1', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6'],
    crew: true, pm: true, perOwnerQuota: 2 });
  const pm = store.bind('pm', 'pm');
  store.execute(pm, compose('q-1'));
  store.execute(pm, compose('q-2'));
  const third = err(() => store.execute(pm, compose('q-3')));
  record('a delegate composes exactly its per-owner quota', /Per-owner team quota/.test(third), third);
  const owned = Number((store.database.get("SELECT COUNT(*) AS n FROM teams WHERE created_by='pm'") as any).n);
  record('two teams are owned by the delegate', owned === 2, 'owned=' + owned);
  store.close();
}

// B) attempt projection: launching new agents stops at the ceiling with LIMIT.
{
  const { store } = open('10-ceiling', { agents: ['lead1', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6'],
    crew: true, maxAttempts: 4, reservedAttempts: 0 }, true);
  const lead = store.bind('lead1', 'lead');
  store.execute(lead, compose('c-1', 2, true));
  store.execute(lead, compose('c-2', 2, true));
  store.execute(lead, compose('c-3', 2, true));
  const seats = seatAgents(store.database).size;
  const fourth = err(() => store.execute(lead, compose('c-4', 2, true)));
  record('three launches fill the 4-seat ceiling', seats === 4, 'seats=' + seats);
  record('the next launch is refused at the ceiling', /Active-attempt limit/.test(fourth), fourth);
  const teams = Number((store.database.get('SELECT COUNT(*) AS n FROM teams') as any).n);
  record('no team was created by the refused compose', teams === 3, 'teams=' + teams);
  store.close();
}

// C) topology: only a current member holding the hub converger role may finalize.
const topo: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
{
  const { store } = open('11-topology', { agents: ['lead1', 'w1', 'w2'], hub: true });
  const lead = store.bind('lead1', 'lead'), w1 = store.bind('w1', 'w1'), w2 = store.bind('w2', 'w2');
  const team = (store.execute(lead, { op: 'team.compose', requestId: 't11-team', template: 'hub',
    size: 3, reason: 'hub', launch: false }) as any).result.team;
  const task1 = (store.execute(lead, { op: 'task.create', requestId: 't11-t1', feature: 'f',
    kind: 'hub', body: 'w' }) as any).result.task;
  const a1 = (store.execute(lead, { op: 'assign', requestId: 't11-a1', task: task1.id, team: team.id,
    assignee: 'w1', goal: 'g', acceptance: 'e' }) as any).result.assignment;
  store.execute(w1, { op: 'report', requestId: 't11-r1', assignment: a1.id, evidence: 'done' });
  const accepted = (store.execute(lead, { op: 'finalize', requestId: 't11-f1', assignment: a1.id,
    decision: 'accept' }) as any).result.assignment;
  topo.push({ criterion: 'the converger assigner finalizes a hub team', pass: accepted.state === 'finalized',
    evidence: 'state=' + accepted.state });
  // The task is created by the dispatcher; w2 (a plain member) only assigns it, to test
  // that the converger rule — not assignment permission — is what denies the finalize.
  const task2 = (store.execute(lead, { op: 'task.create', requestId: 't11-t2', feature: 'f2',
    kind: 'hub', body: 'w2' }) as any).result.task;
  const a2 = (store.execute(w2, { op: 'assign', requestId: 't11-a2', task: task2.id, team: team.id,
    assignee: 'lead1', goal: 'g', acceptance: 'e' }) as any).result.assignment;
  store.execute(lead, { op: 'report', requestId: 't11-r2', assignment: a2.id, evidence: 'done' });
  const denied = err(() => store.execute(w2, { op: 'finalize', requestId: 't11-f2', assignment: a2.id,
    decision: 'accept' }));
  topo.push({ criterion: 'a non-converger member cannot finalize a hub team',
    pass: /Hub aggregation is exclusive to the hub role/.test(denied), evidence: denied });
  store.close();
}

const pass10 = results.every(r => r.pass);
const pass11 = topo.every(r => r.pass);
mkdirSync(join(base, '10-quota-pool'), { recursive: true });
mkdirSync(join(base, '11-topology'), { recursive: true });
writeFileSync(join(base, '10-quota-pool', 'verified.json'),
  JSON.stringify({ test: '10-quota-pool', pass: pass10, results }, null, 2) + '\n');
writeFileSync(join(base, '11-topology', 'verified.json'),
  JSON.stringify({ test: '11-topology', pass: pass11, results: topo }, null, 2) + '\n');
console.log(JSON.stringify({ pass10, results, pass11, topo }));
process.exit(pass10 && pass11 ? 0 : 1);
