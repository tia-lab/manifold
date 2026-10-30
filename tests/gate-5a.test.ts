import test from 'node:test';
import assert from 'node:assert/strict';
import { MutationEnvelopeSchema } from '../src/types/protocol.ts';
import type { Request } from '../src/types/protocol.ts';
import { digest } from '../src/policy.ts';
import { GATE_STAGE_UNAVAILABLE, GATE_VERDICT_STALE, GATE_VERDICT_UNAVAILABLE, GateRunner, applyExternal } from '../src/storage/gate.ts';
import type { ExternalVerdict, GateContext, GateRecord, GateRun, GateStage } from '../src/types/gate.ts';
import { endAttempt, fixture, send } from './helpers.ts';

type Store = ReturnType<ReturnType<typeof fixture>['open']>;

const rows = (store: Store, sql: string, ...args: Array<string | number>) => store.database.all(sql, ...args) as Array<Record<string, unknown>>;
const count = (store: Store, table: string) => Number((store.database.get('SELECT COUNT(*) AS n FROM ' + table) as { n: number }).n);
const gateRows = (store: Store) => rows(store, 'SELECT * FROM gate_decisions ORDER BY seq');

// A synthetic pre-computed verdict, built exactly as a 4a stage would build it: computed
// against the live generation and digests, for one specific body and op.
function external(store: Store, actor: string, request: { op: string } & Record<string, unknown>,
  overrides: Partial<ExternalVerdict> = {}): ExternalVerdict {
  const meta = store.database.get('SELECT policy_generation AS generation, policy, blueprint, limits FROM metadata WHERE singleton=1') as
    { generation?: number; policy?: string; blueprint?: string; limits?: string };
  return {
    stage: 'quality.alignment',
    subjectDigest: digest({ op: request.op, actor, request }),
    verdict: 'allow',
    basisGeneration: Number(meta.generation ?? 0),
    configDigests: { policy: String(meta.policy ?? ''), blueprint: String(meta.blueprint ?? ''), limits: String(meta.limits ?? '') },
    computedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    ...overrides,
  };
}


test('the allow path is byte-identical and writes no gate row', t => {
  const f = fixture(t), sender = f.open(), a = sender.bind('human', 'sender');
  const receiver = f.open(), b = receiver.bind('worker', 'receiver');
  const original = MutationEnvelopeSchema.parse(sender.execute(a, send('one')));
  assert.deepEqual(original.delivery, { publishedAt: null, observedAt: null, processedAt: null });
  assert.deepEqual(original.result, { accepted: true, op: 'send', messageId: original.result.messageId, sequence: 1 });
  // Idempotent replay returns the stored result and still records nothing.
  assert.deepEqual(MutationEnvelopeSchema.parse(sender.execute(a, send('one'))).result, original.result);
  const ack = { op: 'ack', requestId: 'read', messageId: original.result.messageId };
  assert.equal(MutationEnvelopeSchema.parse(receiver.execute(b, ack)).result.op, 'ack');
  assert.deepEqual(MutationEnvelopeSchema.parse(receiver.execute(b, ack)).result.op, 'ack');
  assert.equal(count(sender, 'messages'), 1);
  assert.equal(count(sender, 'operations'), 2);
  assert.deepEqual(gateRows(sender), [], 'an allowed, replayed send and ack record nothing');
});

test('a phase-20 denial rolls the effect back and records exactly one decision', t => {
  const f = fixture(t), sender = f.open(), a = sender.bind('human', 'sender');
  const receiver = f.open(), b = receiver.bind('worker', 'receiver');
  const sent = MutationEnvelopeSchema.parse(sender.execute(a, send('one'))).result;
  // The sender is not the recipient: today's exact-recipient refusal, now a stage verdict.
  assert.throws(() => sender.execute(a, { op: 'ack', requestId: 'wrong', messageId: sent.messageId }),
    { code: 'DENIED', message: /Only the exact message recipient/ });
  const recorded = gateRows(sender);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'permission');
  assert.equal(recorded[0].verdict, 'deny');
  assert.equal(recorded[0].code, 'DENIED');
  assert.equal(recorded[0].op, 'ack');
  assert.equal(recorded[0].request_id, 'wrong');
  assert.equal(recorded[0].actor, 'human');
  assert.equal(recorded[0].subject_digest,
    digest({ op: 'ack', actor: 'human', request: { op: 'ack', requestId: 'wrong', messageId: sent.messageId } }));
  // No effect committed: the message stays unread and no receipt exists for the denial.
  assert.equal(Number((sender.database.get('SELECT processed_at FROM messages WHERE id=?', sent.messageId) as { processed_at?: number }).processed_at ?? 0), 0);
  assert.equal(count(sender, 'operations'), 1);
  assert.equal(MutationEnvelopeSchema.parse(receiver.execute(b, { op: 'ack', requestId: 'read', messageId: sent.messageId })).result.op, 'ack');
});

test('a dead binding is an identity denial: same code, one identity row, no effect', t => {
  const f = fixture(t), store = f.open(), a = store.bind('human', 'sender');
  endAttempt(store, 'human');
  assert.throws(() => store.execute(a, send('stale')), { code: 'STALE_ATTEMPT', message: /no longer the live binding/ });
  assert.equal(count(store, 'messages'), 0);
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'identity.binding');
  assert.equal(recorded[0].code, 'STALE_ATTEMPT');
});

test('a budget denial leaves the queue untouched and records nothing but the denial', t => {
  const f = fixture(t), store = f.open(), a = store.bind('human', 'sender');
  for (let index = 0; index < 64; index++)
    MutationEnvelopeSchema.parse(store.execute(a, send('fill-' + index)));
  assert.equal(gateRows(store).length, 0, 'sixty-four allowed sends record nothing');
  assert.throws(() => store.execute(a, send('overflow')), { code: 'LIMIT', message: /Peer inbox capacity reached/ });
  assert.equal(count(store, 'messages'), 64);
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'budget');
  assert.equal(recorded[0].code, 'LIMIT');
  assert.equal(recorded[0].request_id, 'overflow');
});

test('a supplied allow verdict changes nothing and records nothing', t => {
  const f = fixture(t), store = f.open(), a = store.bind('human', 'sender');
  const request = send('judged');
  const verdict = external(store, 'human', request);
  const result = MutationEnvelopeSchema.parse(store.execute(a, request, { external: { 'quality.alignment': verdict } }));
  assert.equal(result.result.op, 'send');
  assert.equal(count(store, 'messages'), 1);
  assert.deepEqual(gateRows(store), []);
});

test('a supplied deny verdict blocks the effect and records the phase-40 denial', t => {
  const f = fixture(t), store = f.open(), a = store.bind('human', 'sender');
  const request = send('rejected');
  const verdict = external(store, 'human', request, { verdict: 'deny', code: 'DENIED', reason: 'Rubric not met.' });
  assert.throws(() => store.execute(a, request, { external: { 'quality.alignment': verdict } }),
    { code: 'DENIED', message: /Rubric not met/ });
  assert.equal(count(store, 'messages'), 0);
  assert.equal(count(store, 'operations'), 0);
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].stage, 'quality.alignment');
  assert.equal(recorded[0].code, 'DENIED');
});

test('an expired or mismatched verdict is unavailable: open-recorded flags and proceeds', t => {
  const f = fixture(t), store = f.open(), a = store.bind('human', 'sender');
  const expired = send('expired');
  MutationEnvelopeSchema.parse(store.execute(a, expired, {
    external: { 'quality.alignment': external(store, 'human', expired, { expiresAt: Date.now() - 1 }) } }));
  const other = send('other-subject');
  MutationEnvelopeSchema.parse(store.execute(a, other, {
    external: { 'quality.alignment': external(store, 'human', expired) } }));
  // A verdict for another stage or a malformed payload is equally unavailable, never an allow.
  const wrongStage = send('wrong-stage');
  MutationEnvelopeSchema.parse(store.execute(a, wrongStage, {
    external: { 'quality.alignment': external(store, 'human', wrongStage, { stage: 'other.stage' }) } }));
  const recorded = gateRows(store);
  assert.equal(recorded.length, 3);
  for (const row of recorded) {
    assert.equal(row.stage, 'quality.alignment');
    assert.equal(row.verdict, 'flag');
    assert.equal(row.code, GATE_VERDICT_UNAVAILABLE);
  }
  assert.equal(count(store, 'messages'), 3, 'an unavailable judge never refuses the mail');
});

test('a verdict computed against an older generation is downgraded and recorded stale', t => {
  const f = fixture(t), store = f.open(), a = store.bind('human', 'sender');
  const request = send('stale-basis');
  const verdict = external(store, 'human', request, { basisGeneration: 0 });
  const result = MutationEnvelopeSchema.parse(store.execute(a, request, { external: { 'quality.alignment': verdict } }));
  assert.equal(result.result.op, 'send', 'open-recorded: the effect proceeds');
  assert.equal(count(store, 'messages'), 1);
  const recorded = gateRows(store);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].code, GATE_VERDICT_STALE);
  // A digest that no longer matches is the same downgrade, even at the right generation.
  const moved = send('stale-digest');
  MutationEnvelopeSchema.parse(store.execute(a, moved, { external: { 'quality.alignment':
    external(store, 'human', moved, { configDigests: { policy: 'moved', blueprint: 'moved', limits: 'moved' } }) } }));
  assert.equal(gateRows(store).length, 2);
  assert.equal(gateRows(store)[1].code, GATE_VERDICT_STALE);
});

test('a recorded decision is immutable', t => {
  const f = fixture(t), store = f.open(), a = store.bind('human', 'sender');
  assert.throws(() => store.execute(a, send('denied', 'ghost')), { code: 'DENIED' });
  assert.equal(gateRows(store).length, 1);
  assert.throws(() => store.database.run("UPDATE gate_decisions SET reason='rewritten'"),
    /immutable gate decision/);
  assert.equal(String(gateRows(store)[0].reason).includes('rewritten'), false);
});

// --- runner contract: ordering, fail policy and the registry ---------------

const context = (overrides: Partial<GateContext> = {}): GateContext => ({
  actor: 'human', op: 'send', requestId: 'r1', now: 1_000,
  authority: { attempt: 'attempt', agent: 'human', basisGeneration: 2, activeGeneration: 2, fenced: [],
    configDigests: { policy: 'policy', blueprint: 'blueprint', limits: 'limits' } },
  ...overrides,
});
const stage = (id: string, phase: 10 | 20 | 30 | 40, fail: 'closed' | 'open-recorded',
  check: GateStage['check']): GateStage => ({ id, phase, fail, check });
const allow = () => ({ kind: 'allow' as const });
const identity = () => stage('identity.binding', 10, 'closed', allow);
// The helper returns a structurally valid send; the runner takes the parsed request union.
const sendRequest = () => send('r1') as unknown as Request;
function runnerRun(stages: GateStage[], overrides: Partial<GateRun<number>> = {}, recorded: GateRecord[] = []) {
  return new GateRunner().run<number>({
    stages, identity: identity(), actor: 'human', request: sendRequest(), context: () => context(),
    replay: () => undefined, record: decision => recorded.push(decision), ...overrides,
  });
}

test('an open-recorded throw flags and proceeds; the same throw closed denies with its code', () => {
  const recorded: GateRecord[] = [];
  const open = runnerRun([stage('quality.alignment', 40, 'open-recorded', () => { throw new Error('model down'); })],
    {}, recorded);
  assert.equal(open.kind, 'allowed');
  assert.equal(open.kind === 'allowed' && open.flags.length, 1);
  assert.equal(recorded[0].code, GATE_STAGE_UNAVAILABLE);
  assert.equal(recorded[0].verdict, 'flag');

  const closed = runnerRun([stage('budget', 30, 'closed', () => { throw new Error('capacity probe failed'); })]);
  assert.equal(closed.kind, 'denied');
  assert.equal(closed.kind === 'denied' && closed.code, 'STORAGE_UNAVAILABLE');
  assert.equal(closed.kind === 'denied' && closed.failures.length, 1);
  assert.equal(closed.kind === 'denied' && closed.failures[0].stage, 'budget');
});

test('a phase-20 denial short-circuits: replay, capacity and quality never run', () => {
  let replayed = 0, budgeted = 0, judged = 0;
  const outcome = runnerRun([
    stage('permission', 20, 'closed', () => ({ kind: 'deny', code: 'DENIED' as const, reason: 'not routed' })),
    stage('budget', 30, 'closed', () => { budgeted++; return allow(); }),
    stage('quality.alignment', 40, 'open-recorded', () => { judged++; return allow(); }),
  ], { replay: () => { replayed++; return undefined; } });
  assert.equal(outcome.kind, 'denied');
  assert.deepEqual([replayed, budgeted, judged], [0, 0, 0]);
});

test('the receipt probe runs after phases 10 and 20 and before capacity', () => {
  const order: string[] = [];
  const outcome = runnerRun([
    stage('permission', 20, 'closed', () => { order.push('permission'); return allow(); }),
    stage('budget', 30, 'closed', () => { order.push('budget'); return allow(); }),
  ], { replay: () => { order.push('replay'); return undefined; } });
  assert.equal(outcome.kind, 'allowed');
  assert.deepEqual(order, ['permission', 'replay', 'budget']);
  // A replay that returns a result stops the run without spending capacity.
  const replayed = runnerRun([stage('budget', 30, 'closed', () => { order.push('budget-again'); return allow(); })],
    { replay: () => 7 });
  assert.deepEqual(replayed, { kind: 'replay', result: 7 });
  assert.equal(order.includes('budget-again'), false);
});

test('the front-door branch sits between identity and permission', () => {
  let permitted = 0;
  const outcome = runnerRun([
    stage('permission', 20, 'closed', () => { permitted++; return allow(); }),
  ], { branch: () => 42 });
  assert.deepEqual(outcome, { kind: 'replay', result: 42 });
  assert.equal(permitted, 0, 'the branch answers before the permission stage runs');
});

test('the registry refuses a second phase-10 stage, a duplicated id and allow recording', () => {
  assert.throws(() => runnerRun([stage('other', 10, 'closed', allow)]), { code: 'INVALID_REQUEST' });
  assert.throws(() => runnerRun([stage('identity.binding', 20, 'closed', allow)]), { code: 'INVALID_REQUEST' });
  assert.throws(() => runnerRun([{ ...stage('probe', 30, 'closed', allow), recordAllow: true }]),
    { code: 'INVALID_REQUEST' });
});

test('a closed stage downgrades an unusable verdict to its mapped error, never to allow', () => {
  const stale = applyExternal(externalLike({ basisGeneration: 1 }), context(), {
    stage: 'quality.alignment', subjectDigest: digest({ op: 'send', actor: 'human', request: sendRequest() }), fail: 'closed' });
  assert.deepEqual(stale.kind, 'deny');
  assert.equal(stale.kind === 'deny' && stale.code, 'STALE_POLICY');
  const expired = applyExternal(externalLike({ expiresAt: 999 }), context(), {
    stage: 'quality.alignment', subjectDigest: digest({ op: 'send', actor: 'human', request: sendRequest() }), fail: 'closed' });
  assert.equal(expired.kind === 'deny' && expired.code, 'DENIED');
  // No verdict supplied is always an allow: no goal or rubric means nothing is gated.
  assert.deepEqual(applyExternal(undefined, context(), {
    stage: 'quality.alignment', subjectDigest: 'anything', fail: 'closed' }), { kind: 'allow' });
});

function externalLike(overrides: Partial<ExternalVerdict> = {}): ExternalVerdict {
  return {
    stage: 'quality.alignment',
    subjectDigest: digest({ op: 'send', actor: 'human', request: sendRequest() }),
    verdict: 'allow', basisGeneration: 2,
    configDigests: { policy: 'policy', blueprint: 'blueprint', limits: 'limits' },
    computedAt: 900, expiresAt: 2_000, ...overrides,
  };
}
