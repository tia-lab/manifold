import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';

function blueprint(): any {
  const template = (room: string) => ({
    room,
    memberSlots: [{ role: 'lead', count: 1 }, { role: 'engineer', count: 1, maxCount: 2 }],
    topology: { mode: 'sequential' },
    bounds: { minMembers: 2, maxMembers: 3, maxConcurrentAssignments: 2 },
    acceptedTaskKinds: ['task'], retirePolicy: { mode: 'idle' },
  });
  return {
    templates: { optional: template('optional'), required: template('required'), forbidden: template('forbidden') },
    taskKinds: { task: { template: 'optional' } },
    caps: { maxTeams: 4, maxMembersPerTeam: 3, maxActiveAssignments: 5, maxTeamsPerOwner: 2,
      maxClaimsPerAssignment: 2, meshMaxRounds: 2 },
    permissions: {
      owner: { mayAssign: true, mayDispatch: true,
        compose: { templates: ['optional', 'required', 'forbidden'] },
        scale: { templates: ['optional', 'required', 'forbidden'], scope: 'all' }, retireOwn: 'all' },
      lead: {}, engineer: {}, observer: {},
    },
  };
}

function org(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles = { owner: { sendTo: [] }, lead: { sendTo: [] }, engineer: { sendTo: [] }, observer: { sendTo: [] } };
  f.manifest.humanFacingRole = 'owner';
  f.manifest.agents = [
    { id: 'owner', role: 'owner', team: 'main' },
    { id: 'lead', role: 'lead', team: 'main' },
    { id: 'eng1', role: 'engineer', team: 'main' },
    { id: 'eng2', role: 'engineer', team: 'main' },
    { id: 'obs', role: 'observer', team: 'main' },
  ];
  f.setTeams(blueprint());
  const store = f.open();
  return { f, store, owner: store.bind('owner', 'owner-session'), lead: store.bind('lead', 'lead-session'),
    eng1: store.bind('eng1', 'eng1-session'), obs: store.bind('obs', 'obs-session') };
}

function compose(store: any, owner: any, template: string, room: boolean | undefined, requestId: string) {
  return store.execute(owner, { op: 'team.compose', requestId, template, size: 2,
    reason: 'room policy', launch: false, ...(room === undefined ? {} : { room }) }) as any;
}

test('optional, required and forbidden room policies are enforced at compose', t => {
  const { store, owner } = org(t);
  const optional = compose(store, owner, 'optional', true, 'optional-room');
  assert.ok(optional.result.room?.id);
  const noRoom = compose(store, owner, 'optional', false, 'optional-no-room');
  assert.equal(noRoom.result.room, null);
  const required = compose(store, owner, 'required', undefined, 'required-room');
  assert.ok(required.result.room?.id);
  assert.throws(() => compose(store, owner, 'required', false, 'required-no-room'),
    { code: 'INVALID_REQUEST', message: /requires a team room/ });
  assert.throws(() => compose(store, owner, 'forbidden', true, 'forbidden-room'),
    { code: 'INVALID_REQUEST', message: /forbids team rooms/ });
  store.close();
});

test('team.room toggles an optional room and retire closes it', t => {
  const { store, owner, lead } = org(t);
  const composed = compose(store, owner, 'optional', true, 'toggle-room');
  const team = composed.result.team.id, room = composed.result.room.id;
  store.execute(lead, { op: 'room.post', requestId: 'toggle-post', room, conversationId: 'c', body: 'open' });
  assert.throws(() => store.execute(lead, { op: 'team.room', requestId: 'lead-toggle',
    team, enabled: false, reason: 'not principal' }), { code: 'DENIED' });
  const closed = store.execute(owner, { op: 'team.room', requestId: 'close-room',
    team, enabled: false, reason: 'pause' }) as any;
  assert.ok(closed.result.room?.closedAt);
  assert.throws(() => store.execute(lead, { op: 'room.post', requestId: 'closed-post',
    room, conversationId: 'c', body: 'closed' }), { code: 'CONFLICT' });
  assert.equal((store.execute(lead, { op: 'room.read', room }) as any).items.length, 1);
  store.execute(owner, { op: 'team.room', requestId: 'reopen-room', team, enabled: true, reason: 'resume' });
  store.execute(lead, { op: 'room.post', requestId: 'reopened-post', room, conversationId: 'c', body: 'open again' });
  store.execute(owner, { op: 'team.drain', requestId: 'drain-room', team });
  store.execute(owner, { op: 'team.retire', requestId: 'retire-room', team });
  const page = store.execute(owner, { op: 'org.teams', limit: 20 }) as any;
  const retired = page.items.find((item: any) => item.id === team);
  assert.ok(retired.room?.closedAt);
  assert.throws(() => store.execute(lead, { op: 'room.post', requestId: 'retired-post',
    room, conversationId: 'c', body: 'retired' }), { code: 'CONFLICT' });
  store.close();
});

test('observers can be granted and revoked read-only room access', t => {
  const { store, owner, lead, obs } = org(t);
  const composed = compose(store, owner, 'optional', true, 'grant-room');
  const team = composed.result.team.id, room = composed.result.room.id;
  store.execute(lead, { op: 'room.post', requestId: 'grant-post', room, conversationId: 'c', body: 'evidence' });
  assert.throws(() => store.execute(obs, { op: 'room.read', room }), { code: 'ROOM_NOT_GRANTED' });
  const before = (store.execute(obs, { op: 'whoami' }) as any).roomAccess.find((entry: any) => entry.id === room);
  assert.equal(before.access, 'none');
  assert.throws(() => store.execute(lead, { op: 'room.grant', requestId: 'lead-grant',
    room, agent: 'obs', reason: 'not principal' }), { code: 'DENIED' });
  store.execute(owner, { op: 'room.grant', requestId: 'grant-obs', room, agent: 'obs', reason: 'observer' });
  const inbox = () => (store.execute(obs, { op: 'inbox' }) as any).items as any[];
  assert.equal(inbox().length, 1, 'grantee receives one durable control notice');
  assert.equal(inbox()[0].sender, 'control');
  assert.match(inbox()[0].body, new RegExp(room));
  store.execute(obs, { op: 'ack', requestId: 'ack-grant', messageId: inbox()[0].id });
  assert.equal(inbox().length, 0);
  store.execute(owner, { op: 'room.grant', requestId: 'grant-obs', room, agent: 'obs', reason: 'observer' });
  assert.equal(inbox().length, 0, 'grant replay does not duplicate the notice');
  assert.equal((store.execute(obs, { op: 'room.read', room }) as any).items.length, 1);
  assert.equal((store.execute(obs, { op: 'whoami' }) as any).roomAccess
    .find((entry: any) => entry.id === room).access, 'granted');
  assert.throws(() => store.execute(obs, { op: 'room.post', requestId: 'obs-post',
    room, conversationId: 'c', body: 'no' }), { code: 'DENIED' });
  store.execute(owner, { op: 'team.scale', requestId: 'add-eng2', team, add: { agent: 'eng2', role: 'engineer' },
    reason: 'room membership', launch: false });
  const eng2 = store.bind('eng2', 'eng2-session');
  assert.equal((store.execute(eng2, { op: 'room.read', room }) as any).items.length, 1);
  store.execute(owner, { op: 'room.revoke', requestId: 'revoke-obs', room, agent: 'obs', reason: 'done' });
  assert.equal(inbox().length, 1, 'revocation is announced');
  assert.match(inbox()[0].body, /revoked/);
  store.execute(obs, { op: 'ack', requestId: 'ack-revoke', messageId: inbox()[0].id });
  assert.throws(() => store.execute(obs, { op: 'room.read', room }), { code: 'ROOM_NOT_GRANTED' });
  assert.equal((store.execute(obs, { op: 'whoami' }) as any).roomAccess
    .find((entry: any) => entry.id === room).access, 'none');
  store.close();
});

test('read-only readers get a control notice for new room messages, not a delivery', t => {
  const { store, owner, lead, obs } = org(t);
  const composed = compose(store, owner, 'optional', true, 'reader-notice-room');
  const room = composed.result.room.id;
  store.execute(owner, { op: 'room.grant', requestId: 'reader-grant', room, agent: 'obs', reason: 'observer' });
  let inbox = (store.execute(obs, { op: 'inbox' }) as any).items as any[];
  store.execute(obs, { op: 'ack', requestId: 'reader-ack-grant', messageId: inbox[0].id });
  store.execute(lead, { op: 'room.post', requestId: 'reader-post', room, conversationId: 'c', body: 'new evidence' });
  inbox = (store.execute(obs, { op: 'inbox' }) as any).items as any[];
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].sender, 'control');
  assert.match(inbox[0].body, /New room message/);
  assert.equal(Number(store.database.get('SELECT COUNT(*) AS n FROM room_deliveries WHERE recipient=?', 'obs')!.n), 0);
  store.execute(obs, { op: 'ack', requestId: 'reader-ack-message', messageId: inbox[0].id });
  store.close();
});

test('a non-member can request access and receives a pending confirmation', t => {
  const { store, owner, obs } = org(t);
  const composed = compose(store, owner, 'optional', true, 'request-room');
  const room = composed.result.room.id;
  assert.throws(() => store.execute(obs, { op: 'room.read', room }), { code: 'ROOM_NOT_GRANTED' });
  const request = store.execute(obs, { op: 'room.request', requestId: 'request-room-access',
    room, reason: 'observe the design' }) as any;
  assert.equal(request.result.accepted, true);
  assert.equal(request.result.principal, 'owner');
  const mine = (store.execute(obs, { op: 'inbox' }) as any).items;
  assert.equal(mine.length, 1);
  assert.equal(mine[0].sender, 'control');
  assert.match(mine[0].body, /request sent/);
  const principal = (store.execute(owner, { op: 'inbox' }) as any).items;
  assert.equal(principal.length, 1);
  assert.match(principal[0].body, /Room access requested/);
  store.execute(obs, { op: 'room.request', requestId: 'request-room-access',
    room, reason: 'observe the design' });
  assert.equal((store.execute(obs, { op: 'inbox' }) as any).items.length, 1, 'replay is idempotent');
  assert.equal((store.execute(obs, { op: 'whoami' }) as any).roomAccess
    .find((entry: any) => entry.id === room).access, 'requested');
  const idempotent = store.execute(obs, { op: 'room.request', requestId: 'request-room-again',
    room, reason: 'already requested' }) as any;
  assert.equal(idempotent.result.accepted, true);
  assert.equal(idempotent.result.access, 'requested');
  store.close();
});

test('org.teams and whoami expose room membership', t => {
  const { store, owner, lead } = org(t);
  const composed = compose(store, owner, 'optional', true, 'view-room');
  const page = store.execute(owner, { op: 'org.teams', limit: 20 }) as any;
  assert.equal(page.items[0].room.id, composed.result.room.id);
  const me = store.execute(lead, { op: 'whoami' }) as any;
  assert.equal(me.rooms.some((room: any) => room.team === composed.result.team.id && room.closedAt === null), true);
  store.close();
});
