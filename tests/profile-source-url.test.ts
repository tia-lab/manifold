import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CACHE_PROFILES_DIR, CACHE_SOFT_LIMIT_BYTES, PROFILE_LIMIT_BYTES, cacheBytes,
  profileCachePath, readCachedProfile, sha256Hex,
} from '../src/loader/cache.ts';
import { fetchUrlProfile, validateUrlSource } from '../src/loader/source-url.ts';

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'manifold-url-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function profileBytes(extra: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({
    format: 1,
    humanFacingRole: 'lead',
    roles: { lead: { sendTo: [] }, worker: { sendTo: [] } },
    teamIds: ['main'],
    agents: [
      { id: 'lead', role: 'lead', team: 'main' },
      { id: 'worker', role: 'worker', team: 'main' },
    ],
    maxActiveAttempts: 8,
    connection: { serversEnv: 'MANIFOLD_NATS_SERVERS', auth: { mode: 'none' } },
    ...extra,
  }));
}

function okResponse(bytes: Buffer, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(bytes), {
    status: 200, headers: { 'content-length': String(bytes.length), ...headers },
  });
}

function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

function probeStream(bytes = new Uint8Array([0x20])) {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes); },
    cancel() { cancelled = true; },
  });
  return { stream, cancelled: () => cancelled };
}

function fakeFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = async (url: string, init: RequestInit): Promise<Response> => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { impl, calls };
}

const source = { kind: 'url' as const, url: 'https://profiles.example.test/base' };
const expected = 'https://profiles.example.test/base/manifold/eng/2026.10/profile.json';

test('version path, headers, checksum and cache bytes are exact', async t => {
  const root = tempRoot(t);
  const bytes = profileBytes();
  const fake = fakeFetch((url, init) => {
    assert.equal(url, expected);
    assert.equal(init.redirect, 'manual');
    assert.ok(init.signal instanceof AbortSignal);
    const headers = new Headers(init.headers as HeadersInit);
    assert.equal(headers.has('authorization'), false);
    assert.equal(headers.has('cookie'), false);
    assert.equal(headers.get('accept-encoding'), 'identity');
    return okResponse(bytes);
  });
  const result = await fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl });
  assert.equal(result.commit, null);
  assert.equal(result.size, bytes.length);
  assert.equal(result.sha256, sha256Hex(bytes));
  assert.equal(result.cachePath, profileCachePath(root, result.sha256));
  assert.deepEqual(readCachedProfile(root, result.sha256), bytes);
  assert.equal(result.profile.humanFacingRole, 'lead');
  assert.equal(fake.calls.length, 1);
});

test('three redirects succeed and a fourth is refused', async t => {
  const root = tempRoot(t);
  const bytes = profileBytes();
  let step = 0;
  const chain = [
    'https://profiles.example.test/r1',
    'https://profiles.example.test/r2',
    'https://profiles.example.test/r3',
  ];
  const ok = fakeFetch(() => {
    if (step < chain.length) return redirect(chain[step++], step === 1 ? 302 : step === 2 ? 307 : 308);
    return okResponse(bytes);
  });
  const result = await fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: ok.impl });
  assert.equal(result.sha256, sha256Hex(bytes));
  assert.equal(ok.calls.length, 4);

  let count = 0;
  const tooMany = fakeFetch(() => redirect('https://profiles.example.test/r' + (++count)));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: tooMany.impl }),
    { code: 'TRANSPORT_DEGRADED' });
  assert.equal(tooMany.calls.length, 4);
});

test('redirect targets must stay https without credentials or loopback', async t => {
  const root = tempRoot(t);
  for (const location of [
    'http://profiles.example.test/x',
    'https://user:pass@profiles.example.test/x',
    'https://localhost/x',
    'https://127.0.0.1/x',
  ]) {
    const fake = fakeFetch(() => redirect(location));
    await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }),
      { code: 'INVALID_REQUEST' });
  }
});

test('404, 500, network failure and timeout are transport failures', async t => {
  const root = tempRoot(t);
  for (const status of [404, 500, 503]) {
    const fake = fakeFetch(() => new Response('nope', { status }));
    await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }),
      { code: 'TRANSPORT_DEGRADED' });
  }
  const network = fakeFetch(() => { throw new Error('network'); });
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: network.impl }),
    { code: 'TRANSPORT_DEGRADED' });
  const hanging = fakeFetch(() => new Promise<Response>(() => {}));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', {
    fetch: hanging.impl, timeoutMs: 20,
  }), { code: 'TRANSPORT_DEGRADED' });
  assert.equal(cacheBytes(root), 0);
});

test('declared, streamed and lying lengths are bounded', async t => {
  const root = tempRoot(t);
  const oversized = fakeFetch(() => new Response(new Uint8Array(PROFILE_LIMIT_BYTES + 1), {
    status: 200, headers: { 'content-length': String(PROFILE_LIMIT_BYTES + 1) },
  }));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: oversized.impl }),
    { code: 'INVALID_REQUEST' });

  const chunk = new Uint8Array(65536);
  const streamed = fakeFetch(() => new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < 3; i += 1) controller.enqueue(chunk);
      controller.close();
    },
  }), { status: 200 }));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: streamed.impl }),
    { code: 'INVALID_REQUEST' });

  for (const bodyLength of [5, 20]) {
    const declared = bodyLength === 5 ? 10 : 5;
    const lying = fakeFetch(() => new Response(new Uint8Array(bodyLength).fill(0x20), {
      status: 200, headers: { 'content-length': String(declared) },
    }));
    await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: lying.impl }),
      { code: 'TRANSPORT_DEGRADED' });
  }
  assert.equal(cacheBytes(root), 0);
});

test('partial streams, empty bodies and invalid profiles do not write the cache', async t => {
  const root = tempRoot(t);
  const partial = fakeFetch(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"format":1}'));
      controller.error(new Error('connection reset'));
    },
  }), { status: 200 }));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: partial.impl }),
    { code: 'TRANSPORT_DEGRADED' });

  const empty = fakeFetch(() => okResponse(Buffer.alloc(0)));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: empty.impl }),
    { code: 'INVALID_REQUEST' });

  for (const body of ['not json', JSON.stringify({ format: 1 })]) {
    const fake = fakeFetch(() => okResponse(Buffer.from(body)));
    await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }),
      { code: 'INVALID_REQUEST' });
  }
  assert.equal(cacheBytes(root), 0);
});

test('early refusals cancel response bodies', async t => {
  const root = tempRoot(t);
  for (const [headers, code] of [
    [{ 'content-length': 'abc' }, 'TRANSPORT_DEGRADED'],
    [{ 'content-length': String(PROFILE_LIMIT_BYTES + 1) }, 'INVALID_REQUEST'],
  ] as [Record<string, string>, string][]) {
    const probe = probeStream();
    const fake = fakeFetch(() => new Response(probe.stream, { status: 200, headers }));
    await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }), { code });
    assert.equal(probe.cancelled(), true);
  }

  for (const status of [404, 500]) {
    const probe = probeStream();
    const fake = fakeFetch(() => new Response(probe.stream, { status }));
    await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }),
      { code: 'TRANSPORT_DEGRADED' });
    assert.equal(probe.cancelled(), true);
  }

  const redirectProbes: Array<() => boolean> = [];
  let redirectCount = 0;
  const tooMany = fakeFetch(() => {
    const probe = probeStream();
    redirectProbes.push(probe.cancelled);
    return new Response(probe.stream, {
      status: 302, headers: { location: 'https://profiles.example.test/r' + (++redirectCount) },
    });
  });
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: tooMany.impl }),
    { code: 'TRANSPORT_DEGRADED' });
  assert.equal(redirectProbes.length, 4);
  assert.ok(redirectProbes.every(cancelled => cancelled()));

  for (const [location, code] of [
    [null, 'TRANSPORT_DEGRADED'],
    ['http://[', 'TRANSPORT_DEGRADED'],
    ['http://profiles.example.test/x', 'INVALID_REQUEST'],
    ['https://localhost/x', 'INVALID_REQUEST'],
    ['https://user:pass@profiles.example.test/x', 'INVALID_REQUEST'],
    ['https://profiles.example.test/x?query=1', 'INVALID_REQUEST'],
  ] as [string | null, string][]) {
    const probe = probeStream();
    const fake = fakeFetch(() => new Response(probe.stream, {
      status: 302, headers: location ? { location } : {},
    }));
    await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }), { code });
    assert.equal(probe.cancelled(), true);
  }
});

test('a locked oversized stream is cancelled through its reader', async t => {
  const root = tempRoot(t);
  const probe = probeStream(new Uint8Array(PROFILE_LIMIT_BYTES + 1));
  const fake = fakeFetch(() => new Response(probe.stream, { status: 200 }));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }),
    { code: 'INVALID_REQUEST' });
  assert.equal(probe.cancelled(), true);
});

test('a cancellation failure does not mask the original refusal', async t => {
  const root = tempRoot(t);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(1)); },
    cancel() { throw new Error('cancel failed'); },
  });
  const fake = fakeFetch(() => new Response(stream, { status: 500 }));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'TRANSPORT_DEGRADED');
      assert.doesNotMatch((error as Error).message, /cancel failed/);
      return true;
    });
});

test('unsafe sources, profiles and versions are refused before fetch', async t => {
  const root = tempRoot(t);
  for (const url of [
    'http://profiles.example.test/base',
    'https://user:pass@profiles.example.test/base',
    'https://token@profiles.example.test/base',
    'https://localhost/base',
    'https://127.0.0.1/base',
    'https://profiles.example.test/base/../escape',
    'https://profiles.example.test/base?query=1',
    'https://profiles.example.test/base#fragment',
  ]) {
    assert.throws(() => validateUrlSource({ kind: 'url', url }), { code: 'INVALID_REQUEST' });
  }
  const fake = fakeFetch(() => okResponse(profileBytes()));
  for (const [profile, version] of [['../eng', '2026.10'], ['eng', '../2026.10'], ['eng', 'a/b']]) {
    await assert.rejects(fetchUrlProfile(root, source, profile, version, { fetch: fake.impl }),
      { code: 'INVALID_REQUEST' });
  }
  assert.equal(fake.calls.length, 0);
});

test('source fetching refuses to grow the cache past the approved soft cap', async t => {
  const root = tempRoot(t);
  const profiles = join(root, CACHE_PROFILES_DIR);
  mkdirSync(profiles, { recursive: true });
  const sparse = join(profiles, 'f'.repeat(64) + '.json');
  writeFileSync(sparse, '');
  truncateSync(sparse, CACHE_SOFT_LIMIT_BYTES + 1);
  const fake = fakeFetch(() => okResponse(profileBytes()));
  await assert.rejects(fetchUrlProfile(root, source, 'eng', '2026.10', { fetch: fake.impl }),
    { code: 'LIMIT' });
  assert.equal(fake.calls.length, 0);
});
