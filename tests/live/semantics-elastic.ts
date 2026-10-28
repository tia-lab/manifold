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

const pass = results.every(r => r.pass);
mkdirSync(join(base, '10-quota-pool'), { recursive: true });
writeFileSync(join(base, '10-quota-pool', 'verified.json'),
  JSON.stringify({ test: '10-quota-pool', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
