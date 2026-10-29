import test from 'node:test';
import assert from 'node:assert/strict';
import { LaunchPump } from '../src/launch-pump.ts';

test('launch pump retries a failed observation and reports state changes', () => {
  let calls = 0, changes = 0, diagnostics = 0;
  const pump = new LaunchPump({
    observe: () => {
      calls += 1;
      if (calls === 1) throw new Error('temporary Herdr read failure');
      return calls === 2 ? 2 : 0;
    },
  }, { intervalMs: 60_000, clock: () => 42, diagnostic: () => { diagnostics += 1; },
    onStateChange: changed => { changes += changed; } });
  pump.tick();
  assert.equal(calls, 1);
  assert.equal(diagnostics, 1);
  assert.match(String(pump.state.lastError), /STORAGE_UNAVAILABLE/);
  pump.tick();
  assert.equal(calls, 2);
  assert.equal(changes, 2);
  assert.equal(pump.state.lastError, null);
  pump.stop();
  pump.tick();
  assert.equal(calls, 2);
});

test('launch pump starts once and stops cleanly', () => {
  let calls = 0;
  const pump = new LaunchPump({ observe: () => { calls += 1; return 0; } }, { intervalMs: 60_000 });
  pump.start();
  assert.equal(calls, 1);
  assert.throws(() => pump.start(), { code: 'CONFLICT' });
  pump.stop();
});
