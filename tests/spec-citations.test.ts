import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const PLAN = join(root, 'specs/team-elasticity-plan.md');
const CONTRACT = join(root, 'specs/team-elasticity.md');
const CITED = /\u0060((?:[\w.-]+\/)+[^\u0060\s]+)\.(ts|json|md)\u0060/g;
// Suites the plan designs but the repository does not have yet; anything else must exist.
const PLANNED = new Set([
  'tests/team-blueprint-headroom.test.ts', 'tests/team-compose-launch.test.ts',
  'tests/team-limits.test.ts', 'tests/team-topology-override.test.ts',
]);
// Files the plan describes as removed; they must not be cited as present.
const REMOVED = new Set([
  '.pi/manifold/project.json', '.pi/manifold/teams.json', 'profiles/manifold.json',
  'profiles/research.json', 'profiles/research/SKILL.md', 'teams.json',
]);
const citations = (text: string): Array<{ path: string; planned: boolean }> =>
  [...text.matchAll(CITED)].map(match => {
    const path = match[1] + '.' + match[2];
    return { path, planned: PLANNED.has(path) };
  });

test('no spec citation carries a line number', () => {
  for (const file of [PLAN, CONTRACT])
    assert.doesNotMatch(readFileSync(file, 'utf8'), /\.(ts|json|md):\d/,
      file + ' cites a line number; cite the path or symbol instead');
});

test('every file cited by the plan exists, is planned, is removed, or is a glob', () => {
  const cited = citations(readFileSync(PLAN, 'utf8')).filter(entry => !entry.planned);
  assert.ok(cited.length > 10);
  const missing = [...new Set(cited.map(entry => entry.path))]
    .filter(path => !path.includes('*') && !REMOVED.has(path) && !existsSync(join(root, path)));
  assert.deepEqual(missing, []);
});

test('the contract cites only existing files', () => {
  const missing = citations(readFileSync(CONTRACT, 'utf8'))
    .filter(entry => !entry.path.includes('*') && !REMOVED.has(entry.path) && !existsSync(join(root, entry.path)))
    .map(entry => entry.path);
  assert.deepEqual(missing, []);
});

test('the plan references the contract one way', () => {
  const plan = readFileSync(PLAN, 'utf8');
  const contract = readFileSync(CONTRACT, 'utf8');
  assert.match(plan, /specs\/team-elasticity\.md/);
  assert.doesNotMatch(contract, /team-elasticity-plan/);
});
