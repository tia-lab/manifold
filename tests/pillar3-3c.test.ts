import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_DIGEST_PARTICIPANTS, ROOM_DIGEST_PREVIEW, ROOM_DIGEST_RECENT } from '../src/types/protocol.ts';
import { fixture } from './helpers.ts';

// Pillar 3 slice 3c: room.digest — a deterministic, bounded summary derived ONLY from real
// room_messages rows. No model, no compact provider, no network.

function blueprint(): any {
  return {
    templates: { optional: { room: 'optional',
      memberSlots: [{ role: 'lead', count: 1 }, { role: 'engineer', count: 1, maxCount: 2 }],
      topology: { mode: 'sequential' },
      bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
      acceptedTaskKinds: ['task'], retirePolicy: { mode: 'idle' } } },
    taskKinds: { task: { template: 'optional' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 5, maxTeamsPerOwner: 2,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: { owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['optional'] },
      scale: { templates: ['optional'], scope: 'all' }, retireOwn: 'all' },
    lead: {}, engineer: {}, observer: {} },
  };
}

function withRoom(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles = { owner: { sendTo: [] }, lead: { sendTo: [] }, engineer: { sendTo: [] }, observer: { sendTo: [] } };
  f.manifest.humanFacingRole = 'owner';
  f.manifest.agents = [
    { id: 'owner', role: 'owner', team: 'main' },
    { id: 'lead', role: 'lead', team: 'main' },
    { id: 'eng1', role: 'engineer', team: 'main' },
    { id: 'obs', role: 'observer', team: 'main' },
  ];
  f.setTeams(blueprint());
  const store = f.open();
  const owner = store.bind('owner', 'owner-session'), lead = store.bind('lead', 'lead-session');
  const obs = store.bind('obs', 'obs-session');
  const composed = store.execute(owner, { op: 'team.compose', requestId: 'compose-room', template: 'optional',
    size: 2, reason: 'room for 3c', launch: false, room: true }) as any;
  const room = String(composed.result.room.id);
  const post = (body: string, requestId: string) => store.execute(lead,
    { op: 'room.post', requestId, room, conversationId: 'room', body }) as any;
  const digest = (actor: any) => store.execute(actor, { op: 'room.digest', room }) as any;
  const cursorRow = (agent: string) => store.database.get(
    'SELECT seq FROM room_cursors WHERE room=? AND agent=?', room, agent) as any;
  const seed = (sender: string, body: string, at: number) => store.database.run(
    'INSERT INTO room_messages(id,room,sender,conversation,correlation,body,created_at) VALUES(?,?,?,?,?,?,?)',
    'seed-' + sender + '-' + at, room, sender, 'room', null, body, at);
  return { f, store, owner, lead, obs, room, post, digest, cursorRow, seed };
}

// §3c: faithful counts, participants and recent headers for a seeded room.
test('digest reports faithful participants, count, unread and recent headers', t => {
  const { owner, lead, post, digest } = withRoom(t);
  post('first message', 'p1'); post('second message', 'p2');
  // the owner may read any room; posting stays with the member
  const d = digest(owner);
  assert.deepEqual(d.participants, ['lead']);
  assert.equal(d.messageCount, 2);
  assert.equal(d.unread, 2, 'unread counts real rows beyond the (absent) cursor');
  assert.deepEqual(d.recent.map((r: any) => [r.sender, r.preview]),
    [['lead', 'first message'], ['lead', 'second message']]);
  for (const item of d.recent) assert.equal(typeof item.at, 'number');
  assert.deepEqual(Object.keys(d).sort(), ['messageCount', 'ok', 'participants', 'recent', 'unread']);
  assert.deepEqual(digest(lead), d, 'the digest is a function of room state only');
});

// §3c: bounded on every axis — recent count and preview length.
test('recent is capped at N and previews are truncated literal prefixes', t => {
  const { post, digest, owner } = withRoom(t);
  const body = (i: number) => 'message-' + String(i).padStart(2, '0') + '-' + 'x'.repeat(300);
  for (let i = 1; i <= ROOM_DIGEST_RECENT + 2; i++) post(body(i), 'p' + i);
  const d = digest(owner);
  assert.equal(d.recent.length, ROOM_DIGEST_RECENT, 'recent is capped');
  // Oldest-first among the last N, matching room.read's seq order.
  assert.deepEqual(d.recent.map((r: any) => r.preview.slice(0, 10)),
    [3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(i => 'message-' + String(i).padStart(2, '0')));
  for (const item of d.recent) {
    assert.equal(item.preview.length, ROOM_DIGEST_PREVIEW, 'preview is truncated');
    const source = body(Number(item.preview.slice(8, 10)));
    assert.equal(item.preview, source.slice(0, ROOM_DIGEST_PREVIEW), 'preview is a literal prefix');
  }
  assert.equal(d.messageCount, ROOM_DIGEST_RECENT + 2, 'the count is the real total, not the window');
});

// §3c: bounded participants — many senders collapse to a capped, sorted list.
test('participants are distinct, sorted and capped', t => {
  const { digest, owner, seed } = withRoom(t);
  for (let i = 0; i < ROOM_DIGEST_PARTICIPANTS + 8; i++)
    seed('agent-' + String(i).padStart(2, '0'), 'hello ' + i, 1000 + i);
  seed('agent-00', 'second message from the same sender', 2000);
  const d = digest(owner);
  assert.equal(d.participants.length, ROOM_DIGEST_PARTICIPANTS, 'participants are capped');
  assert.deepEqual(d.participants, Array.from({ length: ROOM_DIGEST_PARTICIPANTS },
    (_, i) => 'agent-' + String(i).padStart(2, '0')));
  assert.equal(new Set(d.participants).size, d.participants.length, 'participants are distinct');
  assert.equal(d.messageCount, ROOM_DIGEST_PARTICIPANTS + 9);
});

// §3c: unread follows the caller's cursor, and a digest never advances it.
test('unread matches the caller cursor and the digest does not advance it', t => {
  const { store, lead, room, post, digest, cursorRow } = withRoom(t);
  post('one', 'p1'); post('two', 'p2'); post('three', 'p3');
  assert.equal(cursorRow('lead'), undefined, 'no cursor yet');
  assert.equal(digest(lead).unread, 3);
  assert.equal(cursorRow('lead'), undefined, 'a digest writes no cursor');
  assert.equal(digest(lead).unread, 3, 'repeat digests do not move it either');
  // Reading through the 3a cursor moves the position; the digest then reports zero unread.
  store.execute(lead, { op: 'room.read', room, unreadOnly: true });
  const after = cursorRow('lead');
  assert.equal(Number(after.seq), 3);
  assert.equal(digest(lead).unread, 0);
  assert.equal(Number(cursorRow('lead').seq), 3, 'the digest left the cursor exactly where the read put it');
  post('four', 'p4');
  assert.equal(digest(lead).unread, 1);
});

// §3c: an empty room yields a zeroed digest — no invented content.
test('an empty room yields a zeroed digest with empty recent', t => {
  const { digest, lead } = withRoom(t);
  const d = digest(lead);
  assert.deepEqual(d, { ok: true, participants: [], messageCount: 0, unread: 0, recent: [] });
});

// §3c: the same access rule as room.read, and the same refusal when it fails.
test('a non-member is denied exactly as room.read denies', t => {
  const { store, owner, obs, room, post, digest } = withRoom(t);
  post('one', 'p1');
  const refusal = (run: () => unknown) => {
    try { run(); return { accepted: true }; }
    catch (error) { return { code: (error as any).code, message: String((error as any).message) }; }
  };
  const readRefusal = refusal(() => store.execute(obs, { op: 'room.read', room }));
  const digestRefusal = refusal(() => digest(obs));
  assert.deepEqual(digestRefusal, readRefusal, 'digest refuses with exactly the read refusal');
  assert.equal(digestRefusal.code, 'ROOM_NOT_GRANTED');
  // A granted reader gets both; the grant is the same one room.read honours.
  store.execute(owner, { op: 'room.grant', requestId: 'grant-obs', room, agent: 'obs',
    reason: 'observer needs the digest' });
  assert.equal(digest(obs).messageCount, 1);
  assert.equal((store.execute(obs, { op: 'room.read', room }) as any).items.length, 1);
});

// §3c: deterministic and side-effect free — repeated calls, no mutations anywhere.
test('the digest is deterministic and mutates nothing', t => {
  const { store, lead, post, digest, room } = withRoom(t);
  post('one', 'p1'); post('two', 'p2');
  const snapshot = () => JSON.stringify([
    store.database.all('SELECT seq, sender, body FROM room_messages WHERE room=? ORDER BY seq', room),
    store.database.all('SELECT message, recipient, processed_at FROM room_deliveries ORDER BY message, recipient'),
    store.database.all('SELECT actor, request_id FROM room_operations ORDER BY actor, request_id'),
    store.database.all('SELECT room, agent, seq FROM room_cursors ORDER BY room, agent'),
  ]);
  const before = snapshot();
  const first = JSON.stringify(digest(lead));
  const second = JSON.stringify(digest(lead));
  const third = JSON.stringify(digest(lead));
  assert.equal(first, second);
  assert.equal(second, third);
  assert.equal(snapshot(), before, 'a digest writes nothing anywhere');
});

// §3c: room.read / 3a cursor / 3b projection are untouched by this slice.
test('room.read keeps the 3a cursor and 3b projection behaviour', t => {
  const { store, lead, room, post, cursorRow } = withRoom(t);
  post('one', 'p1'); post('two', 'p2');
  const plain = store.execute(lead, { op: 'room.read', room }) as any;
  assert.deepEqual(Object.keys(plain.items[0]).sort(),
    ['body', 'conversationId', 'correlationId', 'createdAt', 'id', 'sender', 'sequence']);
  assert.deepEqual(plain.items.map((i: any) => i.body), ['one', 'two']);
  const projected = store.execute(lead, { op: 'room.read', room, fields: ['sequence'] }) as any;
  assert.deepEqual(projected.items, [{ sequence: 1 }, { sequence: 2 }]);
  assert.equal(cursorRow('lead'), undefined, 'plain and projected reads still write no cursor');
  const unreadOnly = store.execute(lead, { op: 'room.read', room, unreadOnly: true }) as any;
  assert.equal(unreadOnly.items.length, 2);
  assert.equal(Number(cursorRow('lead').seq), 2, 'unreadOnly still advances the 3a cursor');
});
