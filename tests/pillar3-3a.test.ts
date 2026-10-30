import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';

// Pillar 3 slice 3a: the durable per-member room read cursor behind room.read {unreadOnly}
// and the per-room unread counts in the now view.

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
    size: 2, reason: 'room for 3a', launch: false, room: true }) as any;
  const room = String(composed.result.room.id);
  // `lead` is an active member of the composed team; the owner may read but not post.
  const post = (body: string, requestId: string) => store.execute(lead,
    { op: 'room.post', requestId, room, conversationId: 'room', body }) as any;
  const cursor = (agent: string) => Number((store.database.get(
    'SELECT seq FROM room_cursors WHERE room=? AND agent=?', room, agent) as any)?.seq ?? 0);
  const hasCursor = (agent: string) => Boolean(store.database.get(
    'SELECT 1 AS ok FROM room_cursors WHERE room=? AND agent=?', room, agent));
  const unread = (actor: any) => (store.execute(actor, { op: 'now' }) as any).roomUnread;
  // room.post reports the delivery count; the cursor tracks the message seq, so look it up.
  const seqOf = (messageId: string) => Number((store.database.get(
    'SELECT seq FROM room_messages WHERE id=?', messageId) as any).seq);
  return { f, store, owner, lead, obs, room, post, cursor, hasCursor, unread, seqOf };
}

// §3a: strictly post-cursor items, a monotonic advance, and a second read with nothing new.
test('unreadOnly returns only post-cursor items and advances the cursor', t => {
  const { store, lead, room, post, cursor, hasCursor, seqOf } = withRoom(t);
  post('one', 'p1'); post('two', 'p2'); post('three', 'p3');
  assert.equal(hasCursor('lead'), false, 'no cursor until the first unreadOnly read');
  const first = store.execute(lead, { op: 'room.read', room, unreadOnly: true }) as any;
  assert.deepEqual(first.items.map((i: any) => i.body), ['one', 'two', 'three']);
  assert.equal(first.next, null);
  assert.equal(cursor('lead'), first.items.at(-1).sequence);
  // New mail only.
  post('four', 'p4'); const five = post('five', 'p5');
  const second = store.execute(lead, { op: 'room.read', room, unreadOnly: true }) as any;
  assert.deepEqual(second.items.map((i: any) => i.body), ['four', 'five']);
  assert.equal(cursor('lead'), seqOf(String(five.result.messageId)));
  // A second unreadOnly read in a row has nothing new and does not move the cursor.
  const third = store.execute(lead, { op: 'room.read', room, unreadOnly: true }) as any;
  assert.deepEqual(third.items, []);
  assert.equal(third.next, null);
  assert.equal(cursor('lead'), seqOf(String(five.result.messageId)));
});

// §3a: reads stay bounded and paginated; each page advances the cursor to its last item.
test('unreadOnly paginates and advances the cursor per page', t => {
  const { store, owner, room, post, cursor } = withRoom(t);
  for (let i = 1; i <= 5; i++) post('m' + i, 'pg' + i);
  const page1 = store.execute(owner, { op: 'room.read', room, unreadOnly: true, limit: 2 }) as any;
  assert.deepEqual(page1.items.map((i: any) => i.body), ['m1', 'm2']);
  assert.equal(page1.next, page1.items.at(-1).sequence);
  assert.equal(cursor('owner'), page1.items.at(-1).sequence);
  const page2 = store.execute(owner, { op: 'room.read', room, unreadOnly: true, limit: 2 }) as any;
  assert.deepEqual(page2.items.map((i: any) => i.body), ['m3', 'm4']);
  assert.equal(cursor('owner'), page2.items.at(-1).sequence);
  const page3 = store.execute(owner, { op: 'room.read', room, unreadOnly: true, limit: 2 }) as any;
  assert.deepEqual(page3.items.map((i: any) => i.body), ['m5']);
  assert.equal(page3.next, null);
  const done = store.execute(owner, { op: 'room.read', room, unreadOnly: true, limit: 2 }) as any;
  assert.deepEqual(done.items, []);
  assert.equal(cursor('owner'), page3.items.at(-1).sequence);
});

// §3a: the cursor is monotonic — a re-read, a stale caller `after`, or an older write never rewinds.
test('the cursor never rewinds', t => {
  const { store, lead, room, post, cursor } = withRoom(t);
  post('one', 'r1'); post('two', 'r2');
  const read = store.execute(lead, { op: 'room.read', room, unreadOnly: true }) as any;
  const top = cursor('lead');
  assert.equal(top, read.items.at(-1).sequence);
  // A caller-supplied after is ignored while unreadOnly is true, so a stale 0 cannot re-read
  // (and therefore cannot rewind) the room.
  const stale = store.execute(lead, { op: 'room.read', room, after: 0, unreadOnly: true }) as any;
  assert.deepEqual(stale.items, []);
  assert.equal(cursor('lead'), top);
  // A plain read with a caller after is unchanged and never touches the cursor.
  const plain = store.execute(lead, { op: 'room.read', room, after: 0 }) as any;
  assert.equal(plain.items.length, 2);
  assert.equal(cursor('lead'), top);
  // The advance itself is monotonic even if an older position is offered.
  store.database.run('INSERT INTO room_cursors(room,agent,seq,updated_at) VALUES(?,?,?,?)' +
    ' ON CONFLICT(room,agent) DO UPDATE SET seq=MAX(seq,excluded.seq), updated_at=excluded.updated_at',
    room, 'lead', 1, Date.now());
  assert.equal(cursor('lead'), top);
});

// §3a default-off: absent unreadOnly, room.read is exactly today's read and leaves no cursor.
test('absent unreadOnly, room.read is byte-identical to today', t => {
  const { store, lead, room, post, hasCursor } = withRoom(t);
  post('one', 'd1'); post('two', 'd2'); post('three', 'd3');
  const page = store.execute(lead, { op: 'room.read', room, after: 0, limit: 2 }) as any;
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next', 'ok']);
  for (const item of page.items)
    assert.deepEqual(Object.keys(item).sort(),
      ['body', 'conversationId', 'correlationId', 'createdAt', 'id', 'sender', 'sequence']);
  assert.deepEqual(page.items.map((i: any) => i.body), ['one', 'two']);
  assert.equal(page.next, page.items.at(-1).sequence);
  const rest = store.execute(lead, { op: 'room.read', room, after: page.next, limit: 2 }) as any;
  assert.deepEqual(rest.items.map((i: any) => i.body), ['three']);
  assert.equal(rest.next, null);
  assert.equal(hasCursor('lead'), false, 'a plain read writes no cursor');
});

// §3a: the now view carries per-room unread counts, and only when there is something new.
test('unread counts are accurate, zero when caught up, and absent from a settled view', t => {
  const { store, lead, room, post } = withRoom(t);
  post('one', 'u1'); post('two', 'u2');
  assert.deepEqual((store.execute(lead, { op: 'now' }) as any).roomUnread, [{ room, unread: 2 }]);
  const read = store.execute(lead, { op: 'room.read', room, unreadOnly: true }) as any;
  assert.equal(read.items.length, 2);
  const settled = store.execute(lead, { op: 'now' }) as any;
  assert.equal(Object.hasOwn(settled, 'roomUnread'), false, 'a caught-up room is omitted');
  post('three', 'u3');
  assert.deepEqual((store.execute(lead, { op: 'now' }) as any).roomUnread, [{ room, unread: 1 }]);
});

// §3a: an OBSERVER (room_readers) gets the same cursor and count benefit, not just members.
test('an observer gets the cursor and the unread count', t => {
  const { store, owner, obs, room, post, cursor, unread, seqOf } = withRoom(t);
  store.execute(owner, { op: 'room.grant', requestId: 'grant-obs', room, agent: 'obs',
    reason: 'observer needs the room' });
  post('one', 'o1'); const two = post('two', 'o2');
  assert.deepEqual(unread(obs), [{ room, unread: 2 }]);
  const read = store.execute(obs, { op: 'room.read', room, unreadOnly: true }) as any;
  assert.deepEqual(read.items.map((i: any) => i.body), ['one', 'two']);
  assert.equal(cursor('obs'), seqOf(String(two.result.messageId)));
  assert.deepEqual((store.execute(obs, { op: 'room.read', room, unreadOnly: true }) as any).items, []);
  const settled = store.execute(obs, { op: 'now' }) as any;
  assert.equal(Object.hasOwn(settled, 'roomUnread'), false);
});
