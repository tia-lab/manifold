import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';

function teams(): any {
  return {
    version: 1,
    templates: {
      crew: {
        memberSlots: [{ role: 'lead', count: 1 }, { role: 'engineer', count: 1 }],
        topology: { mode: 'sequential' },
        bounds: { minMembers: 2, maxMembers: 2, maxConcurrentAssignments: 2 },
        acceptedTaskKinds: ['task'], retirePolicy: { mode: 'idle' },
      },
    },
    taskKinds: { task: { template: 'crew' } },
    caps: { maxTeams: 2, maxMembersPerTeam: 2, maxActiveAssignments: 4, maxTeamsPerOwner: 2,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true, compose: { templates: ['crew'] },
        scale: { templates: ['crew'], scope: 'all' }, retireOwn: 'all' },
      lead: {}, engineer: {}, outsider: {},
    },
  };
}

function org(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles = { owner: { sendTo: [] }, lead: { sendTo: [] }, engineer: { sendTo: [] }, outsider: { sendTo: [] } };
  f.manifest.humanFacingRole = 'owner';
  f.manifest.agents = [
    { id: 'owner', role: 'owner', team: 'main' },
    { id: 'lead', role: 'lead', team: 'main' },
    { id: 'eng', role: 'engineer', team: 'main' },
    { id: 'outsider', role: 'outsider', team: 'main' },
  ];
  f.setTeams(teams());
  return f;
}

function roomFixture(t: Parameters<typeof fixture>[0]) {
  const f = org(t);
  const store = f.open(), owner = store.bind('owner', 'owner-session');
  const lead = store.bind('lead', 'lead-session');
  const eng = store.bind('eng', 'eng-session');
  const outsider = store.bind('outsider', 'outsider-session');
  const composed = store.execute(owner, { op: 'team.compose', requestId: 'team-room',
    template: 'crew', size: 2, reason: 'room core', launch: false }) as any;
  const room = store.rooms.open(composed.result.team.id);
  return { f, store, owner, lead, eng, outsider, team: composed.result.team, room };
}

test('one room post creates one message and deliveries for active members except the sender', t => {
  const { store, lead, eng, room } = roomFixture(t);
  const posted = store.execute(lead, { op: 'room.post', requestId: 'room-post',
    room, conversationId: 'design', body: 'Design proposal' }) as any;
  assert.equal(posted.result.accepted, true);
  assert.equal(posted.result.delivered, 1);
  const messageId = posted.result.messageId;
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM room_messages') as any).n), 1);
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM room_deliveries') as any).n), 1);
  assert.equal((store.database.get('SELECT recipient FROM room_deliveries WHERE message=?', messageId) as any).recipient, 'eng');
  const read = store.execute(eng, { op: 'room.read', room }) as any;
  assert.equal(read.items[0].id, messageId);
  assert.equal(read.items[0].sender, 'lead');
  assert.equal(read.items[0].body, 'Design proposal');
  store.close();
});

test('room reads are member/owner only, and ACK is per delivery and idempotent', t => {
  const { store, owner, lead, eng, outsider, room } = roomFixture(t);
  const posted = store.execute(lead, { op: 'room.post', requestId: 'room-ack',
    room, conversationId: 'design', body: 'Review this' }) as any;
  const messageId = posted.result.messageId;
  assert.equal((store.execute(owner, { op: 'room.read', room }) as any).items.length, 1);
  assert.equal((store.execute(lead, { op: 'room.read', room }) as any).items.length, 1);
  assert.throws(() => store.execute(outsider, { op: 'room.read', room }),
    { code: 'ROOM_NOT_GRANTED', message: /control message/ });
  assert.throws(() => store.execute(outsider, { op: 'room.read', room: 'not-a-room' }),
    { code: 'ROOM_NOT_FOUND' });
  assert.throws(() => store.execute(outsider, { op: 'room.post', requestId: 'outside-post',
    room, conversationId: 'x', body: 'no' }), { code: 'DENIED' });
  const first = store.execute(eng, { op: 'ack', requestId: 'room-ack-1', messageId }) as any;
  assert.equal(first.result.accepted, true);
  const again = store.execute(eng, { op: 'ack', requestId: 'room-ack-2', messageId }) as any;
  assert.equal(again.result.accepted, true);
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM room_deliveries WHERE message=? AND processed_at IS NOT NULL', messageId) as any).n), 1);
  assert.throws(() => store.execute(outsider, { op: 'ack', requestId: 'room-ack-3', messageId }), { code: 'DENIED' });
  store.close();
});

test('a room post is idempotent by requestId and rejects conflicting input', t => {
  const { store, lead, room } = roomFixture(t);
  const first = store.execute(lead, { op: 'room.post', requestId: 'stable-room-post',
    room, conversationId: 'c', body: 'same' }) as any;
  const again = store.execute(lead, { op: 'room.post', requestId: 'stable-room-post',
    room, conversationId: 'c', body: 'same' }) as any;
  assert.equal(again.result.messageId, first.result.messageId);
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM room_messages') as any).n), 1);
  assert.throws(() => store.execute(lead, { op: 'room.post', requestId: 'stable-room-post',
    room, conversationId: 'c', body: 'different' }), { code: 'CONFLICT' });
  store.close();
});

test('a closed room refuses posts but remains readable', t => {
  const { store, lead, eng, room } = roomFixture(t);
  store.execute(lead, { op: 'room.post', requestId: 'before-close',
    room, conversationId: 'c', body: 'before' });
  store.database.run('UPDATE rooms SET closed_at=? WHERE id=?', Date.now(), room);
  assert.throws(() => store.execute(lead, { op: 'room.post', requestId: 'after-close',
    room, conversationId: 'c', body: 'after' }), { code: 'CONFLICT' });
  assert.equal((store.execute(eng, { op: 'room.read', room }) as any).items.length, 1);
  store.close();
});

test('fresh stores are schema v6 and expose the room tables', t => {
  const { store } = roomFixture(t);
  assert.equal(Number((store.database.get('SELECT version FROM metadata') as any).version), 6);
  for (const table of ['rooms', 'room_messages', 'room_deliveries', 'room_readers', 'room_operations'])
    assert.equal(String((store.database.get('SELECT name FROM sqlite_master WHERE type=? AND name=?', 'table', table) as any)?.name), table);
  store.close();
});

test('room retention prunes processed messages but never unread deliveries', t => {
  const f = org(t);
  f.limits.maxStoredRoomMessages = 1000;
  f.save();
  const store = f.open(), owner = store.bind('owner', 'owner-retention');
  const composed = store.execute(owner, { op: 'team.compose', requestId: 'retention-team',
    template: 'crew', size: 2, reason: 'retention', launch: false }) as any;
  const room = store.rooms.open(composed.result.team.id);
  for (let index = 0; index < 1001; index += 1)
    store.database.run('INSERT INTO room_messages(id,room,sender,conversation,body,created_at) VALUES(?,?,?,?,?,?)',
      'm-' + index, room, 'lead', 'retention', 'body', Date.now());
  store.rooms.prune();
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM room_messages') as any).n), 1000);
  store.database.run('INSERT INTO room_messages(id,room,sender,conversation,body,created_at) VALUES(?,?,?,?,?,?)',
    'unread-message', room, 'lead', 'retention', 'unread', Date.now());
  store.database.run('INSERT INTO room_deliveries(message,recipient) VALUES(?,?)', 'unread-message', 'eng');
  store.rooms.prune();
  assert.equal(Number((store.database.get('SELECT COUNT(*) AS n FROM room_messages') as any).n), 1000);
  assert.ok(store.database.get('SELECT id FROM room_messages WHERE id=?', 'unread-message'));
  store.close();
});

test('inbox, status, now and observe include unread room deliveries', t => {
  const { store, lead, eng, room } = roomFixture(t);
  const posted = store.execute(lead, { op: 'room.post', requestId: 'inbox-room',
    room, conversationId: 'design', body: 'Room body' }) as any;
  assert.equal((store.execute(eng, { op: 'status' }) as any).pending, 1);
  const inbox = store.execute(eng, { op: 'inbox' }) as any;
  assert.equal(inbox.roomItems.length, 1);
  assert.equal(inbox.roomItems[0].id, posted.result.messageId);
  assert.equal(inbox.roomItems[0].room, room);
  assert.equal(inbox.roomItems[0].body, 'Room body');
  const now = store.execute(eng, { op: 'now' }) as any;
  assert.equal(now.pendingRooms.length, 1);
  assert.equal(now.pendingRooms[0].room, room);
  const revision = store.observe(eng);
  assert.ok(revision > 0);
  assert.equal((store.execute(eng, { op: 'inbox' }) as any).roomItems.length, 1);
  store.execute(eng, { op: 'ack', requestId: 'inbox-room-ack', messageId: posted.result.messageId });
  assert.equal((store.execute(eng, { op: 'status' }) as any).pending, 0);
  assert.equal((store.execute(eng, { op: 'inbox' }) as any).roomItems, undefined);
  assert.equal((store.execute(eng, { op: 'now' }) as any).pendingRooms.length, 0);
  store.close();
});

test('room reads expose sequence cursors and paginate without gaps', t => {
  const { store, lead, room } = roomFixture(t);
  for (const [i, body] of ['one', 'two', 'three'].entries())
    store.execute(lead, { op: 'room.post', requestId: 'page-' + i, room, conversationId: 'c', body });
  const page = store.execute(lead, { op: 'room.read', room, limit: 2 }) as any;
  assert.equal(page.items.length, 2);
  assert.ok(page.items.every((item: any) => Number.isInteger(item.sequence)));
  assert.equal(page.next, page.items[1].sequence);
  const rest = store.execute(lead, { op: 'room.read', room, after: page.next, limit: 2 }) as any;
  assert.equal(rest.items.length, 1);
  assert.equal(rest.items[0].body, 'three');
  assert.equal(rest.next, null);
  store.close();
});
