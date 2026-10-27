import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const PLAN = join(root, 'specs/team-elasticity-plan.md');
const CONTRACT = join(root, 'specs/team-elasticity.md');
// Path/symbol citations only: line numbers go stale silently, so the plan no longer has any.
const IMPLEMENTATION = /\u0060((?:src|scripts)\/[^\u0060\s]+\.(?:ts|json|md))\u0060/g;
const ANY_FILE = /\u0060((?:src|tests|scripts)\/[^\u0060\s]+\.(?:ts|json|md))\u0060/g;
const citations = (text: string, pattern: RegExp): string[] => [...text.matchAll(pattern)].map(match => match[1]);

test('every implementation file cited by the plan exists', () => {
  const cited = new Set(citations(readFileSync(PLAN, 'utf8'), IMPLEMENTATION));
  assert.ok(cited.size > 10);
  assert.deepEqual([...cited].filter(path => !existsSync(join(root, path))), []);
});

test('the contract cites only existing files', () => {
  const missing = citations(readFileSync(CONTRACT, 'utf8'), ANY_FILE).filter(path => !existsSync(join(root, path)));
  assert.deepEqual(missing, []);
});

test('the plan references the contract one way', () => {
  const plan = readFileSync(PLAN, 'utf8');
  const contract = readFileSync(CONTRACT, 'utf8');
  assert.match(plan, /specs\/team-elasticity\.md/);
  assert.doesNotMatch(contract, /team-elasticity-plan/);
});
