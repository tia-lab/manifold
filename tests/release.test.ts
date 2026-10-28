import test from 'node:test';
import assert from 'node:assert/strict';
import { bumpVersion, isSemver, mergeChangelog, renderSection } from '../scripts/release-lib.ts';

test('release versions bump patch, minor and major', () => {
  assert.equal(bumpVersion('0.1.0', 'patch'), '0.1.1');
  assert.equal(bumpVersion('0.1.0', 'minor'), '0.2.0');
  assert.equal(bumpVersion('0.1.0', 'major'), '1.0.0');
  assert.equal(bumpVersion('1.9.9', 'patch'), '1.9.10');
  assert.equal(isSemver('0.0.1'), true);
  assert.equal(isSemver('1.2'), false);
});

test('release sections group conventional commits and preserve existing history', () => {
  const section = renderSection('0.2.0', '2026-10-28', [
    { hash: 'a', subject: 'feat(rooms): add request access' },
    { hash: 'b', subject: 'fix: correct pagination' },
    { hash: 'c', subject: 'docs: explain release' },
  ]);
  assert.match(section, /## \[0\.2\.0\] - 2026-10-28/);
  assert.match(section, /### Features[\s\S]*rooms: add request access/);
  assert.match(section, /### Fixes[\s\S]*correct pagination/);
  assert.match(section, /### Other[\s\S]*explain release/);
  const merged = mergeChangelog('# Changelog\n\nintro\n\n## [0.1.0] - 2026-01-01\n\n- old\n', section);
  assert.ok(merged.indexOf('## [0.2.0]') < merged.indexOf('## [0.1.0]'));
  assert.match(merged, /## \[0\.1\.0\] - 2026-01-01[\s\S]*- old/);
});
