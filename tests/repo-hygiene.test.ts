import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '..');
const LEGACY_FILES = [
  '.pi/manifold/profiles/manifold.json',
  '.pi/manifold/profiles/research.json',
  '.pi/manifold/profiles/research/SKILL.md',
];
const SKIP_DIRS = ['node_modules', '.git', '.dev', '.pi/manifold/state', '.pi/manifold/cache', '.pi/manifold/sessions'];
// This file names the forbidden identifiers on purpose; never scan itself.
// Code, skills and shipped configuration are scanned; historical specs and the
// acceptance ledger legitimately record the old names.
const SCAN_ROOTS = ['src', 'skills', 'tests', 'examples', '.pi/manifold/profiles'];

function walk(dir: string, files: string[] = []): string[] {
  // Symlinks are live-test runtime roots under /tmp, possibly dangling: neither directory nor file here.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const rel = relative(repo, path);
    if (SKIP_DIRS.some(skip => rel === skip || rel.startsWith(skip + '/'))) continue;
    if (entry.isDirectory()) walk(path, files);
    else if (entry.isFile() && /\.(ts|md|json)$/.test(entry.name)) files.push(rel);
  }
  return files;
}
const scanned = SCAN_ROOTS.flatMap(root => walk(join(repo, root)));
const matching = (pattern: RegExp) => scanned.filter(file => !file.endsWith('repo-hygiene.test.ts') && pattern.test(readFileSync(join(repo, file), 'utf8')));

test('obsolete configuration, profiles and op names are gone', () => {
  for (const file of LEGACY_FILES) assert.equal(existsSync(join(repo, file)), false, file);
  const catalog = JSON.parse(readFileSync(join(repo, '.pi/manifold/config.json'), 'utf8'));
  assert.deepEqual(Object.keys(catalog.profiles), ['pm-managed']);
  assert.deepEqual(catalog.limits, { maxActiveAttempts: 20, reservedAttempts: 1, maxStoredMessages: 200000 });
  assert.deepEqual(matching(/org\.blueprint/), [], 'the legacy op name must not remain');
  assert.deepEqual(matching(/team\.(?:create|propose)\b/), [],
    'the superseded creation and proposal ops must not remain');
  assert.deepEqual(matching(/mayCreateTeam|mayScaleTeam|mayRetireTeam|mayProposeTemplate/), [],
    'legacy permission fields must not remain');
  assert.deepEqual(matching(/maxActiveAttempts/).filter(file => file.startsWith('.pi/manifold/profiles')), [],
    'ceilings live in project limits, never in a profile');
});
