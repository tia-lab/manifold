import { Store } from '../../src/storage/store.ts';

const s = new Store(process.argv[2]);
console.log('READY');
try {
  const binding = s.bind('human', 'contention-child');
  console.log(JSON.stringify(s.execute(binding, { op: 'send', requestId: 'child', to: 'worker', conversationId: 'test', body: 'from child' })));
  s.release(binding);
} finally { s.close(); }
