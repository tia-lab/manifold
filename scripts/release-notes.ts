import { readFileSync } from 'node:fs';
import { changelogSection } from './release-lib.ts';

// Prints the CHANGELOG.md section of one released version, for the GitHub Release.
const version = (process.argv[2] ?? '').replace(/^v/, '');
const section = changelogSection(readFileSync('CHANGELOG.md', 'utf8'), version);
if (!section) {
  console.error('release-notes: CHANGELOG.md has no section for ' + (version || '(no version)'));
  process.exit(1);
}
console.log(section);
