import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { Store } from '../src/storage/store.ts';
import { expandProfile } from '../src/loader/expand.ts';
import { validateProfile } from '../src/loader/schema.ts';
import type { Launcher, PaneProvider, SessionTerminator } from '../src/types/org.ts';

function compactTeams(value: any, root: string): any {
  const launchProfiles = value.launchProfiles
    ? Object.fromEntries(Object.entries(value.launchProfiles).map(([id, profile]: [string, any]) => {
        const cwd = profile.cwd ? relative(root, profile.cwd) || '.' : profile.cwd;
        return [id, { ...profile, cwd }];
      }))
    : undefined;
  return {
    templates: value.templates,
    ...(value.taskKinds ? { taskKinds: value.taskKinds } : {}),
    ...(value.caps ? { caps: value.caps } : {}),
    ...(value.permissions ? { permissions: value.permissions } : {}),
    ...(launchProfiles ? { launchProfiles } : {}),
    ...(value.deadlines ? { deadlines: value.deadlines } : {}),
  };
}

export function fixture(t?: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'manifold-test-'));
  mkdirSync(join(root, '.pi/manifold'), { recursive: true });
  const base = JSON.parse(readFileSync(new URL('../examples/communication.project.json', import.meta.url), 'utf8'));
  const { projectId: _exampleProject, limits: baseLimits, ...compact } = base;
  compact.connection.serversEnv = 'MANIFOLD_TEST_NATS';
  const projectId = 'test_' + randomUUID();
  const manifest = expandProfile(validateProfile(compact), projectId, root).manifest;
  const limits = { ...(baseLimits ?? { maxActiveAttempts: 8, reservedAttempts: 1 }) };
  let teams: any = null;
  const save = () => {
    const value: any = {
      format: 1,
      projectId: manifest.projectId,
      humanFacingRole: manifest.humanFacingRole,
      roles: manifest.roles,
      teamIds: manifest.teamIds,
      agents: manifest.agents,
      connection: manifest.connection,
    };
    value.limits = limits;
    if (teams) value.teams = compactTeams(teams, root);
    writeFileSync(join(root, '.pi/manifold/project.json'), JSON.stringify(value));
  };
  const setTeams = (value: any) => { teams = value; save(); };
  save();
  const stores: Store[] = [];
  const cleanup = () => { for (const s of stores) s.close(); rmSync(root, { recursive: true, force: true }); };
  t?.after(cleanup);
  return { root, manifest, limits, save, setTeams, cleanup, open: (launcher?: Launcher, paneProvider?: PaneProvider,
    terminator?: SessionTerminator) => {
    const s = new Store(root, { launcher, paneProvider, terminator }); stores.push(s); return s;
  } };
}
export const send = (requestId: string, to = 'worker', body = 'ping') => ({ op: 'send', requestId, to, conversationId: 'test', body });

// Test transport: a connected stub so activation's broker preflight can be exercised
// without a real NATS server. The pump publishes/flushes against it and stays 'connected'.
export async function stubTransport(): Promise<any> {
  return {
    isClosed: () => false,
    subscribe: () => ({ unsubscribe() {} }),
    publish: () => {},
    flush: async () => {},
    close: async () => {},
  };
}

// Make a composed member reachable for assignment without fabricating a live attempt:
// a launch row still in flight is exactly the pending window the product accepts.
export function pendingLaunch(store: Store, team: string, agent: string): void {
  const now = Date.now(), intent = randomUUID();
  store.database.run(
    'INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state) VALUES(?,?,?,?,?,?)',
    intent, team, 'pipeline', JSON.stringify([{ agent, role: 'worker' }]), 'human', 'proposed');
  store.database.run(
    'INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at)' +
    ' VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    randomUUID(), intent, team, agent, 'scale', 'provisioned', agent, 'w9:p-pending', 'requested', now, now);
}

export function pendingMembers(store: Store, team: string): void {
  for (const row of store.database.all('SELECT agent FROM team_members WHERE team=? AND left_at IS NULL', team)) {
    const agent = String(row.agent);
    if (store.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent)) continue;
    pendingLaunch(store, team, agent);
  }
}

// End a live attempt without closing the store (simulates a session that stopped while its
// assignment stayed open, e.g. before a rebind that requires zero live attempts).
export function endAttempt(store: Store, agent: string): void {
  store.database.run('UPDATE attempts SET ended_at=? WHERE agent=? AND ended_at IS NULL', Date.now(), agent);
}

// Bind every unbound member of a team: a running crew, used where seeding a pending
// launch intent would reserve the identities and block a later compose.
export function liveMembers(store: Store, team: string): void {
  for (const row of store.database.all('SELECT agent FROM team_members WHERE team=? AND left_at IS NULL', team)) {
    const agent = String(row.agent);
    if (!store.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent))
      store.bind(agent, agent + '-live');
  }
}
