import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { Store } from '../src/storage/store.ts';
import { validatePolicy } from '../src/policy.ts';
import type { Launcher, PaneProvider, SessionTerminator } from '../src/types/org.ts';

export function fixture(t?: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'manifold-test-'));
  const manifest = validatePolicy(JSON.parse(readFileSync(new URL('../examples/communication.config.json', import.meta.url), 'utf8')));
  manifest.projectId = 'test_' + randomUUID();
  // Fixtures default to communication only; organization tests opt in with teams: true.
  manifest.teams = false;
  manifest.connection.serversEnv = 'MANIFOLD_TEST_NATS';
  mkdirSync(join(root, '.pi/manifold'), { recursive: true });
  const stores: Store[] = [];
  const save = () => writeFileSync(join(root, '.pi/manifold/config.json'), JSON.stringify(manifest));
  save();
  const cleanup = () => { for (const s of stores) s.close(); rmSync(root, { recursive: true, force: true }); };
  t?.after(cleanup);
  return { root, manifest, save, cleanup, open: (launcher?: Launcher, paneProvider?: PaneProvider,
    terminator?: SessionTerminator) => {
    const s = new Store(root, { launcher, paneProvider, terminator }); stores.push(s); return s;
  } };
}
export const send = (requestId: string, to = 'worker', body = 'ping') => ({ op: 'send', requestId, to, conversationId: 'test', body });
