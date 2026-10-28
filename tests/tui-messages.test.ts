import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.ts';
import { openMessages } from '../src/tui/messages.ts';
import { filters, loadFeed, visibleItems } from '../src/tui/message-feed.ts';

function blueprint(): any {
  return {
    templates: {
      crew: {
        room: 'optional',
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
      lead: {}, engineer: {},
    },
  };
}

function setup(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  f.manifest.roles = { owner: { sendTo: [] }, lead: { sendTo: [] }, engineer: { sendTo: [] } };
  f.manifest.humanFacingRole = 'owner';
  f.manifest.agents = [
    { id: 'owner', role: 'owner', team: 'main' },
    { id: 'lead', role: 'lead', team: 'main' },
    { id: 'eng', role: 'engineer', team: 'main' },
  ];
  f.setTeams(blueprint());
  const store = f.open();
  const owner = store.bind('owner', 'owner-session');
  const lead = store.bind('lead', 'lead-session');
  const eng = store.bind('eng', 'eng-session');
  const composed = store.execute(owner, { op: 'team.compose', requestId: 'tui-team', template: 'crew',
    size: 2, reason: 'tui room', launch: false, room: true }) as any;
  return { store, owner, lead, eng, team: composed.result.team, room: composed.result.room.id };
}

test('the Messages screen lists a room, posts and acknowledges through the TUI', async t => {
  const { store, lead, eng, room } = setup(t);
  const incoming = store.execute(eng, { op: 'room.post', requestId: 'tui-incoming',
    room, conversationId: 'tui', body: 'Incoming message' }) as any;
  const before = store.execute(lead, { op: 'inbox' }) as any;
  assert.equal(before.roomItems.length, 1);
  const notices: string[] = [];
  let roomStep = 0, menuStep = 0;
  const ctx = {
    ui: {
      select: async (title: string, options: string[]) => {
        if (title === 'Messages · rooms') {
          menuStep += 1;
          return menuStep === 1 ? options[0] : undefined;
        }
        if (title.startsWith('Room ')) {
          roomStep += 1;
          if (roomStep === 1) return 'Post a message';
          if (roomStep === 2) return 'Acknowledge latest';
          return 'Back';
        }
        return undefined;
      },
      editor: async () => 'Reply from TUI',
      notify: (text: string) => { notices.push(text); },
    },
  } as any;
  await openMessages(ctx, store, lead);
  const read = store.execute(lead, { op: 'room.read', room, limit: 20 }) as any;
  assert.equal(read.items.length, 2);
  assert.ok(read.items.some((message: any) => message.body === 'Reply from TUI'));
  const after = store.execute(lead, { op: 'inbox' }) as any;
  assert.equal(after.roomItems, undefined);
  const processed = store.database.get('SELECT processed_at FROM room_deliveries WHERE message=?', incoming.result.messageId) as any;
  assert.ok(processed.processed_at !== null);
  assert.ok(notices.some(text => text.includes('Message posted')));
  assert.ok(notices.some(text => text.includes('Acknowledged')));
  store.close();
});

test('the live feed includes room history and exposes a room filter', t => {
  const { store, lead, eng, room } = setup(t);
  store.execute(eng, { op: 'room.post', requestId: 'feed-room', room,
    conversationId: 'feed', body: 'Feed message' });
  const snapshot = loadFeed(store, lead);
  assert.ok(snapshot.items.some(item => item.kind === 'room' && item.body === 'Feed message'));
  const roomFilter = filters(snapshot).find(filter => filter.kind === 'room' && filter.roomId === room);
  assert.ok(roomFilter);
  assert.ok(visibleItems(snapshot, roomFilter!).some(item => item.body === 'Feed message'));
  store.close();
});
