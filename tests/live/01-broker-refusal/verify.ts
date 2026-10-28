import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname;
const root = join(here, 'root');
const state = join(root, '.pi/manifold/state/manifold.sqlite');
const log = join(root, 'logs/lead.txt');
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });

record('state database exists (activation created it)', existsSync(state), state);
let attempts = -1, teams = -1;
if (existsSync(state)) {
  const db = new DatabaseSync(state, {});  // SELECT-only; read-only handles miss live WAL frames
  try {
    attempts = Number((db.prepare('SELECT COUNT(*) AS n FROM attempts').get() as { n: number }).n);
    teams = Number((db.prepare('SELECT COUNT(*) AS n FROM teams').get() as { n: number }).n);
  } finally { db.close(); }
}
record('0 attempts written', attempts === 0, 'attempts=' + attempts);
record('0 teams written', teams === 0, 'teams=' + teams);
const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
record('pane reports TRANSPORT_DEGRADED', /TRANSPORT_DEGRADED/.test(text), log);
record('refusal names MANIFOLD_NATS_SERVERS', /MANIFOLD_NATS_SERVERS/.test(text), log);
const pass = results.every(entry => entry.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '01-broker-refusal', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
