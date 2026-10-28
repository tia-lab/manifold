import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = import.meta.dirname;
const results: Array<{ criterion: string; pass: boolean; evidence: string }> = [];
const record = (criterion: string, pass: boolean, evidence: string) => results.push({ criterion, pass, evidence });
const count = (root: string, sql: string, ...args: any[]) => {
  const db = new DatabaseSync(join(root, '.pi/manifold/state/manifold.sqlite'), {});
  db.exec('PRAGMA query_only=ON');
  try { return Number((db.prepare(sql).get(...args) as any).n); } finally { db.close(); }
};
const sessionLog = (root: string, agent: string) => {
  const dir = join(root, '.pi/manifold/sessions', agent);
  return existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith('.jsonl'))
    .map(n => readFileSync(join(dir, n), 'utf8')).join('\n') : '';
};
const quota = join(here, 'root'), ceiling = join(here, 'root-ceiling');
const quotaLog = sessionLog(quota, 'pm');
record('10a: the delegate owns exactly two teams', count(quota, "SELECT COUNT(*) AS n FROM teams WHERE created_by='pm'") === 2,
  'owned=' + count(quota, "SELECT COUNT(*) AS n FROM teams WHERE created_by='pm'"));
record('10a: the third compose is refused by the per-owner quota',
  /Per-owner team quota reached \(2\/2\)/.test(quotaLog), 'pm session log');
record('10a: two launches happened (one per crew)', count(quota, 'SELECT COUNT(*) AS n FROM launches') === 2,
  'launches=' + count(quota, 'SELECT COUNT(*) AS n FROM launches'));
const leadLog = sessionLog(ceiling, 'lead1');
record('10b: two crews launched, the third is refused at the ceiling',
  /Active-attempt limit/.test(leadLog) && count(ceiling, 'SELECT COUNT(*) AS n FROM teams') === 2,
  'teams=' + count(ceiling, 'SELECT COUNT(*) AS n FROM teams'));
record('10b: no team was created by the refused compose',
  count(ceiling, 'SELECT COUNT(*) AS n FROM teams') === 2, 'teams=' + count(ceiling, 'SELECT COUNT(*) AS n FROM teams'));
const pass = results.every(r => r.pass);
writeFileSync(join(here, 'verified.json'), JSON.stringify({ test: '10-quota-pool', pass, results }, null, 2) + '\n');
console.log(JSON.stringify({ pass, results }));
process.exit(pass ? 0 : 1);
