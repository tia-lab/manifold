import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { fixture } from './helpers.ts';

test('independent storage process waits for contention and commits exactly once', { timeout: 10000 }, async t => {
  const f = fixture(t), s = f.open();
  s.database.db.exec('BEGIN IMMEDIATE');
  const child = spawn(process.execPath, [fileURLToPath(new URL('./workers/storage.ts', import.meta.url)), f.root], { stdio: ['ignore', 'pipe', 'pipe'] });
  const ended = once(child, 'exit');
  let output = '', diagnostic = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { diagnostic += data; });
  const lines = createInterface({ input: child.stdout });
  const deadline = setTimeout(() => child.kill(), 6000);
  try {
    await once(lines, 'line');
    assert.match(output, /READY/);
    await sleep(100); s.database.db.exec('COMMIT');
    const [code] = await ended;
    assert.equal(code, 0, diagnostic);
    assert.equal(s.database.get('SELECT COUNT(*) AS n FROM messages')!.n, 1);
    assert.equal(s.database.get('SELECT COUNT(*) AS n FROM operations')!.n, 1);
  } finally { clearTimeout(deadline); lines.close(); if (child.exitCode === null) child.kill(); }
});
