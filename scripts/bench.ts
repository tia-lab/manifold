import { performance } from 'node:perf_hooks';
import { fixture, send } from '../tests/helpers.ts';
import { MutationEnvelopeSchema } from '../src/types/protocol.ts';

const f = fixture();
try {
  const s = f.open(), a = s.bind('human', 'bench-a'), b = s.bind('worker', 'bench-b');
  const timings: number[] = [];
  for (let i = 0; i < 200; i++) {
    const start = performance.now();
    const result = MutationEnvelopeSchema.parse(s.execute(a, send('bench-' + i)));
    timings.push(performance.now() - start);
    s.execute(b, { op: 'ack', requestId: 'ack-' + i, messageId: result.result.messageId });
  }
  timings.sort((a, b) => a - b);
  const start = performance.now();
  for (let i = 0; i < 100; i++) s.observe(b);
  console.log(JSON.stringify({ node: process.version, retainedMessages: 200, samples: timings.length,
    sendMedianMs: timings[100], sendP95Ms: timings[190], idleReconcileMeanMs: (performance.now() - start) / 100,
    limitation: 'local WAL/FULL timing, no universal throughput or power-loss claim' }));
} finally { f.cleanup(); }
