import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const PLAN = join(root, 'specs/team-elasticity-plan.md');
const CONTRACT = join(root, 'specs/team-elasticity.md');
const CITED = /\u0060((?:[\w.-]+\/)+[^\u0060\s]+)\.(ts|json|md)\u0060/g;
// The plan is archived history: it deliberately names files that no longer exist.
// Its citations are not validated; the current contract's citations still are.
const citations = (text: string): string[] =>
  [...text.matchAll(CITED)].map(match => match[1] + '.' + match[2]);

test('no spec citation carries a line number', () => {
  for (const file of [PLAN, CONTRACT])
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\.(ts|json|md):\d/,
      file + ' cites a line number; cite the path or symbol instead');
});

test('the contract cites only existing files', () => {
  const missing = [...new Set(citations(readFileSync(CONTRACT, 'utf8')))]
    .filter(path => !path.includes('*') && !existsSync(join(root, path)));
  assert.deepEqual(missing, []);
});

test('the plan references the contract one way', () => {
  const plan = readFileSync(PLAN, 'utf8');
  const contract = readFileSync(CONTRACT, 'utf8');
  assert.match(plan, /specs\/team-elasticity\.md/);
  assert.doesNotMatch(contract, /team-elasticity-plan/);
});
