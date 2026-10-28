import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname;
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : '';
const attemptsOf = (root: string, agent: string): number => {
  const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
  db.exec('PRAGMA query_only=ON');
  try {
    // Durable, post-close fact: a successful bind creates one attempt row; a refused duplicate
    // creates none. Liveness cannot be checked after the panes close (closing releases attempts).
    return Number((db.prepare('SELECT COUNT(*) AS n FROM attempts WHERE agent=?')
      .get(agent) as { n: number }).n);
  } finally { db.close(); }
};
const connectedRoot = join(here, 'root');
const unreachableRoot = join(here, 'root-unreachable');
const connectedLog = read(join(connectedRoot, 'logs/lead.txt'));
const unreachableLog = read(join(unreachableRoot, 'logs/lead.txt'));
const duplicateLog = read(join(connectedRoot, 'logs/duplicate.txt'));

record('(a) activation connected, transport not degraded',
  /"transport"?\s*:\s*"connected"/.test(connectedLog) && !/degraded/.test(connectedLog), 'root/logs/lead.txt');
record('(a) exactly one attempt row for the lead', attemptsOf(connectedRoot, 'lead') === 1,
  'attempt rows=' + attemptsOf(connectedRoot, 'lead'));
record('(b) unreachable endpoint refused', /TRANSPORT_DEGRADED/.test(unreachableLog) &&
  /unreachable|timed out/i.test(unreachableLog), 'root-unreachable/logs/lead.txt');
record('(b) no attempt written', attemptsOf(unreachableRoot, 'lead') === 0,
  'attempt rows=' + attemptsOf(unreachableRoot, 'lead'));
record('(c) duplicate agent bind refused', /CONFLICT|already bound|INACTIVE/i.test(duplicateLog),
  'root/logs/duplicate.txt');
record('(c) the duplicate bind created no second attempt', attemptsOf(connectedRoot, 'lead') === 1,
  'attempt rows=' + attemptsOf(connectedRoot, 'lead'));
const pass = results.every(entry => entry.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '02-activation-connect', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
