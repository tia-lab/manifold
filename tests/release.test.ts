import test from 'node:test';
import assert from 'node:assert/strict';
import { bumpVersion, changelogSection, ciState, isSemver, mergeChangelog, renderSection } from '../scripts/release-lib.ts';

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

test('a release needs the newest CI run of the commit to be green', () => {
  const ok = { status: 'completed', conclusion: 'success' }, bad = { status: 'completed', conclusion: 'failure' };
  assert.equal(ciState([]), 'missing');
  assert.equal(ciState([{ status: 'in_progress', conclusion: null }, ok]), 'pending');
  assert.equal(ciState([bad, ok]), 'failed');
  assert.equal(ciState([ok, bad]), 'green');
  assert.equal(ciState([{ status: 'completed', conclusion: 'cancelled' }]), 'failed');
});

test('release notes contain exactly one changelog section', () => {
  const log = '# Changelog\n\n## [0.2.0] - 2026-02-01\n\n### Fixes\n\n- new\n## [0.1.0] - 2026-01-01\n\n- old\n';
  assert.equal(changelogSection(log, '0.2.0'), '### Fixes\n\n- new');
  assert.equal(changelogSection(log, '0.1.0'), '- old');
  assert.equal(changelogSection(log, '0.3.0'), '');
});
