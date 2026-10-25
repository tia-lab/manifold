import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

// Reuse the installed host SDK; do not install another Pi or track host paths.
function packageRoot(entry: string, name: string): string {
  let dir = dirname(realpathSync(entry));
  while (dir !== dirname(dir)) {
    const file = join(dir, 'package.json');
    if (existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).name === name) return dir;
    dir = dirname(dir);
  }
  throw new Error('Cannot locate installed host package: ' + name);
}
let executable: string | undefined;
for (const dir of (process.env.PATH ?? '').split(delimiter)) {
  const file = join(dir, 'pi');
  try { accessSync(file, constants.X_OK); executable = file; break; } catch { /* next PATH entry */ }
}
if (!executable) throw new Error('Install the supported Pi host before checking this extension.');
const sdk = packageRoot(executable, '@earendil-works/pi-coding-agent');
const require = createRequire(join(sdk, 'package.json'));
const peers = {
  '@earendil-works/pi-coding-agent': sdk,
  '@earendil-works/pi-tui': packageRoot(require.resolve('@earendil-works/pi-tui'), '@earendil-works/pi-tui'),
  typebox: packageRoot(require.resolve('typebox'), 'typebox'),
};
for (const [name, source] of Object.entries(peers)) {
  const target = resolve('node_modules', name);
  if (!existsSync(target)) { mkdirSync(dirname(target), { recursive: true }); symlinkSync(source, target, 'dir'); }
}
execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'], { stdio: 'inherit' });
const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { encoding: 'utf8' }).trim().split('\n');
for (const file of new Set(files)) {
  if (!/\.(ts|md|json)$/.test(file) || !existsSync(file)) continue;
  const count = readFileSync(file, 'utf8').trimEnd().split('\n').length;
  if (count > 700) throw new Error(file + ' exceeds 700 lines: ' + count);
}
console.log('Strict TypeScript and repository 700-line checks passed (host SDK peers linked locally).');
