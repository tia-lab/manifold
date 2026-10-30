import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';

// Pillar 3 slice 3b: the EXISTING fields projection applies to room.read, so a metadata-only
// read can omit bodies; absent fields stays byte-identical to today.

const FULL_KEYS = ['body', 'conversationId', 'correlationId', 'createdAt', 'id', 'sender', 'sequence'];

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
  const composed = store.execute(owner, { op: 'team.compose', requestId: 'compose-room', template: 'optional',
    size: 2, reason: 'room for 3b', launch: false, room: true }) as any;
  const room = String(composed.result.room.id);
  const post = (body: string, requestId: string) => store.execute(lead,
    { op: 'room.post', requestId, room, conversationId: 'room', body }) as any;
  const cursor = (agent: string) => Number((store.database.get(
    'SELECT seq FROM room_cursors WHERE room=? AND agent=?', room, agent) as any)?.seq ?? 0);
  const seqOf = (messageId: string) => Number((store.database.get(
    'SELECT seq FROM room_messages WHERE id=?', messageId) as any).seq);
  return { store, owner, lead, room, post, cursor, seqOf };
}

// §3b: a projected read returns only the requested keys and omits bodies.
test('a projected room read returns only the requested fields and omits bodies', t => {
  const { store, lead, room, post } = withRoom(t);
  post('one', 'p1'); post('two', 'p2');
  const page = store.execute(lead, { op: 'room.read', room, fields: ['sequence', 'sender'] }) as any;
  assert.deepEqual(page.items, [{ sequence: 1, sender: 'lead' }, { sequence: 2, sender: 'lead' }]);
  for (const item of page.items) {
    assert.equal(Object.hasOwn(item, 'body'), false, 'a projected item carries no body');
    assert.deepEqual(Object.keys(item).sort(), ['sender', 'sequence']);
  }
  // The envelope is untouched: ok and the pagination cursor survive projection.
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next', 'ok']);
  assert.equal(page.ok, true);
  assert.equal(page.next, null);
  // A metadata-only page is strictly smaller than the full one.
  const full = store.execute(lead, { op: 'room.read', room }) as any;
  assert.ok(JSON.stringify(page.items).length < JSON.stringify(full.items).length);
});

// §3b default-off: absent fields returns exactly today's items.
test('fields absent returns full items byte-identical to today', t => {
  const { store, lead, room, post } = withRoom(t);
  post('one', 'p1'); post('two', 'p2');
  const page = store.execute(lead, { op: 'room.read', room, after: 0, limit: 20 }) as any;
  assert.deepEqual(Object.keys(page).sort(), ['items', 'next', 'ok']);
  assert.equal(page.items.length, 2);
  for (const item of page.items) {
    assert.deepEqual(Object.keys(item).sort(), FULL_KEYS);
    assert.equal(typeof item.body, 'string');
  }
  assert.deepEqual(page.items.map((i: any) => i.body), ['one', 'two']);
  assert.deepEqual(page.items.map((i: any) => i.sequence), [1, 2]);
  assert.equal(page.next, null);
});

// §3b + 3a: projection composes with unreadOnly; only the returned shape narrows.
test('projection composes with unreadOnly and the cursor still advances', t => {
  const { store, lead, room, post, cursor, seqOf } = withRoom(t);
  post('one', 'p1'); post('two', 'p2'); post('three', 'p3');
  const page = store.execute(lead, { op: 'room.read', room, unreadOnly: true, fields: ['sequence', 'body'] }) as any;
  assert.deepEqual(page.items, [{ sequence: 1, body: 'one' }, { sequence: 2, body: 'two' },
    { sequence: 3, body: 'three' }]);
  assert.equal(cursor('lead'), 3);
  const again = store.execute(lead, { op: 'room.read', room, unreadOnly: true, fields: ['sequence'] }) as any;
  assert.deepEqual(again.items, [], 'the projected read still advanced the cursor');
  assert.equal(cursor('lead'), 3);
  // A projection that omits sequence does not stop the advance: the cursor tracks the window.
  const four = post('four', 'p4');
  const narrow = store.execute(lead, { op: 'room.read', room, unreadOnly: true, fields: ['sender'] }) as any;
  assert.deepEqual(narrow.items, [{ sender: 'lead' }]);
  assert.equal(cursor('lead'), seqOf(String(four.result.messageId)));
});

// §3b: full readability is preserved — omitting fields still returns the body.
test('full readability is preserved after a projected read', t => {
  const { store, lead, room, post } = withRoom(t);
  post('one', 'p1'); post('two', 'p2');
  store.execute(lead, { op: 'room.read', room, unreadOnly: true, fields: ['sequence'] });
  const full = store.execute(lead, { op: 'room.read', room, after: 0 }) as any;
  assert.deepEqual(full.items.map((i: any) => i.body), ['one', 'two']);
  for (const item of full.items) assert.deepEqual(Object.keys(item).sort(), FULL_KEYS);
});

// §3b: request handling matches the other read ops exactly (invalid, empty, unknown fields).
test('fields requests are handled exactly as the other read ops handle them', t => {
  const { store, lead, room, post } = withRoom(t);
  post('one', 'p1');
  const outcome = (run: () => unknown) => {
    try { run(); return 'accepted'; } catch (error) {
      return 'threw:' + ((error as { code?: string }).code ?? (error as Error).name);
    }
  };
  // An empty fields array is refused by the same projection schema for both ops.
  assert.equal(outcome(() => store.execute(lead, { op: 'room.read', room, fields: [] })),
    outcome(() => store.execute(lead, { op: 'inbox', fields: [] })));
  assert.match(outcome(() => store.execute(lead, { op: 'room.read', room, fields: [] })), /^threw:/);
  // Unknown field names project to empty objects, exactly like inbox (never an error, never a leak).
  const roomUnknown = store.execute(lead, { op: 'room.read', room, fields: ['nope'] }) as any;
  const inboxUnknown = store.execute(lead, { op: 'inbox', fields: ['nope'] }) as any;
  assert.equal(roomUnknown.items.length, 1, 'projection narrows the same item set, never hides it');
  assert.deepEqual(roomUnknown.items, [{}]);
  assert.ok(inboxUnknown.items.every((item: any) => Object.keys(item).length === 0),
    'inbox projects unknown fields to empty objects too, so the rule is shared');
  // Too many fields hits the same bound (max 32).
  const many = Array.from({ length: 33 }, (_, i) => 'f' + i);
  assert.equal(outcome(() => store.execute(lead, { op: 'room.read', room, fields: many })),
    outcome(() => store.execute(lead, { op: 'inbox', fields: many })));
  // And fields still rides the same help contract as every other read op.
  const help = store.execute(lead, { op: 'help', for: 'room.read' }) as any;
  assert.ok(Object.hasOwn(help.fields, 'fields'));
  assert.ok(Object.hasOwn(help.fields, 'unreadOnly'));
});
