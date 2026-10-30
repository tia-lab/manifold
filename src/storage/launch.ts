import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ZodType } from 'zod';
import { digest, PRIMARY_ROOT_NAME } from '../policy.ts';
import type { WorkspaceRoots } from '../policy.ts';
import { WorkspaceSchema } from '../types/policy.ts';
import type { Workspace } from '../types/policy.ts';
import { LaunchError, ManifoldError, requireThat } from '../errors.ts';
import { seatAgents } from './seats.ts';
import { assertTeamTransition } from '../teams.ts';
import type { Database } from './database.ts';
import type {
  TeamsBlueprint, CreationIntent, Launch, LaunchObservation, LaunchProfile, LaunchPurpose, Launcher, MemberInput,
  PaneProvider, PaneProvision, Team,
} from '../types/org.ts';
import { CreationIntentSchema, LaunchSchema } from '../types/org.ts';
import type { OrgMutationResult, Request } from '../types/protocol.ts';

type TeamLaunch = Extract<Request, { op: 'team.launch' }>;
type TeamReconcile = Extract<Request, { op: 'team.reconcile' }>;
type LaunchPage = Extract<Request, { op: 'org.launches' }>;

export interface LaunchEnvironment {
  database: Database;
  root: string;
  /** Declared workspace roots; a root-scoped profile launches inside its named root. */
  workspaceRoots: WorkspaceRoots;
  humanFacingRole: string;
  teamsBlueprint: TeamsBlueprint | undefined;
  parse<T>(schema: ZodType<T>, value: unknown): T;
  team(id: string): Team;
  requireCompose(actor: string, template: string): void;
  requireScale(actor: string, team: Team): void;
  isOwner(actor: string): boolean;
  limits: { maxActiveAttempts: number; reservedAttempts: number };
  history(team: string, event: string, detail: string, actor: string, request: { requestId: string }): void;
  liveAttempt(agent: string): boolean;
  launcher: Launcher;
  paneProvider: PaneProvider;
  launchEnv?: Readonly<Record<string, string>>;
  mutate<T extends { requestId: string }>(actor: string, request: T, guard: () => void,
    work: () => OrgMutationResult): OrgMutationResult;
}

export const NO_LAUNCHER: Launcher = {
  launch: () => { throw new LaunchError('No launch adapter is configured.', false); },
};
const CONFIG_PATH = '.pi/manifold/config.json';
const CONFIG_LIMIT = 64 * 1024;
/**
 * Read the optional workspace block from the active project config. Absent (or an
 * unreadable file) means the default single-root contract: the loader owns config
 * presence, and a project without one has no secondary roots. A present but
 * invalid block is refused rather than silently ignored.
 */
export function readWorkspaceBlock(root: string): Workspace | undefined {
  let text: string;
  try { text = readFileSync(join(root, CONFIG_PATH), 'utf8') }
  catch { return undefined }
  requireThat(text.length <= CONFIG_LIMIT, 'INVALID_REQUEST', 'config.json is too large.')
  let value: unknown;
  try { value = JSON.parse(text) } catch {
    throw new ManifoldError('INVALID_REQUEST', 'config.json is not valid JSON.')}
  const raw = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as { workspace?: unknown }).workspace
    : undefined
  if (raw === undefined) return undefined
  const parsed = WorkspaceSchema.safeParse(raw)
  requireThat(parsed.success, 'INVALID_REQUEST', 'Invalid workspace block in config.json.')
  return parsed.data}

export const NO_PANE_PROVIDER: PaneProvider = {
  provide: () => {
    throw new LaunchError('No pane provider is configured; this profile needs a pinned pane.', false);
  },
  renameTab: () => {
    throw new LaunchError('No pane provider is configured; cannot relabel a page tab.', false);
  },
};

const PANE_ID = /^[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
const TAB_ID = /^[A-Za-z0-9]+:t[A-Za-z0-9]+$/;
const MAX_LAUNCH_NAME = 32;
// Herdr agent names are 1..32 lowercase letters/digits/-/_ and must start with a
// lowercase letter. Team scope is carried by a digest suffix because the full
// team id and agent id together exceed that bound.
export function launchName(team: string, agent: string, humanFacing: boolean): string {
  const clean = (value: string) => value.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z]+/, '').slice(0, 20);
  const teamPart = clean(team) || 'team';
  const agentPart = clean(agent) || 'agent';
  const full = humanFacing ? 'lead-' + agentPart : 'team-' + teamPart + '-' + agentPart;
  if (full.length <= MAX_LAUNCH_NAME) return full;
  const tag = digest({ team, agent, humanFacing }).slice(0, 8);
  const prefix = humanFacing ? 'lead-' : 'team-';
  const body = humanFacing ? agentPart : teamPart + '-' + agentPart;
  return prefix + body.slice(0, MAX_LAUNCH_NAME - prefix.length - tag.length - 1) + '-' + tag;
}
// The human-facing member gets its own tab series; teammates share team-<meaningful name>.
// A profile hint wins.
const tabLabel = (teamName: string, humanFacing: boolean, profile: LaunchProfile): string =>
  profile.tab ?? (humanFacing ? 'lead' : 'team-' + teamName);
interface TabPage { page: number; total: number; first: boolean }
interface PageRelabel { total: number; tabs: string[]; base: string }

export class LaunchService {
  private readonly env: LaunchEnvironment;
  constructor(env: LaunchEnvironment) { this.env = env; }
  private isHumanFacing(role: string | undefined): boolean { return role === this.env.humanFacingRole; }
  // A root-scoped profile launches inside its named workspace root. The portable
  // schema pins cwd to ".", so the named root itself is the only launch directory.
  private resolveProfile(profile: LaunchProfile): LaunchProfile {
    if (profile.root === undefined || profile.root === PRIMARY_ROOT_NAME) return profile
    const target = this.env.workspaceRoots.roots.get(profile.root)
    requireThat(target, 'INVALID_REQUEST',
      'Launch profile names an undeclared workspace root: ' + profile.root + '.')
    return { ...profile, cwd: target }}
  private row(id: string): Launch {
    const row = this.env.database.get('SELECT * FROM launches WHERE id=?', id) as Record<string, unknown> | undefined;
    requireThat(row, 'INVALID_REQUEST', 'Unknown launch.');
    return this.env.parse(LaunchSchema, {
      id: row.id, intent: row.intent, team: row.team, agent: row.agent, purpose: row.purpose,
      profile: row.profile, name: row.name, pane: row.pane, state: row.state,
      failureSource: row.failure_source, claimedAt: row.claimed_at,
      observedName: row.observed_name, observedPane: row.observed_pane, detail: row.detail,
      requestedAt: row.requested_at, updatedAt: row.updated_at,
    });
  }
  private intent(id: string): CreationIntent {
    const row = this.env.database.get('SELECT * FROM creation_intents WHERE id=?', id) as
      Record<string, unknown> | undefined;
    requireThat(row, 'INVALID_REQUEST', 'Unknown creation intent.');
    return this.env.parse(CreationIntentSchema, {
      id: row.id, team: row.team, template: row.template,
      members: this.members(String(row.members_json)), proposedBy: row.proposed_by,
      state: row.state, reconciledOutcome: row.reconciled_outcome,
    });
  }
  private members(json: string): MemberInput[] {
    try { return JSON.parse(json) as MemberInput[]; } catch {
      throw new ManifoldError('STORAGE_UNAVAILABLE', 'Corrupt creation intent members; preserve history.');
    }
  }
  private rows(intent: string): Launch[] {
    return (this.env.database.all('SELECT id FROM launches WHERE intent=? ORDER BY id', intent) as
      Array<{ id: string }>).map(row => this.row(String(row.id)));
  }
  private recordIntent(team: string, template: string, members: MemberInput[], actor: string,
    state: 'proposed' | 'launch_requested' | 'reconciled', outcome: 'success' | 'failed' | 'active' | null): string {
    const id = randomUUID();
    this.env.database.run(`INSERT INTO creation_intents(id,team,template,members_json,proposed_by,state,reconciled_outcome)
      VALUES(?,?,?,?,?,?,?)`, id, team, template, JSON.stringify(members), actor, state, outcome);
    return id;
  }
  private profileFor(member: MemberInput): string {
    requireThat(member.profile, 'INVALID_REQUEST', 'Launching member ' + member.agent + ' requires a profile.');
    requireThat(this.env.teamsBlueprint?.launchProfiles?.[member.profile], 'INVALID_REQUEST',
      'Launch profile is not owner-approved: ' + member.profile + '.');
    return member.profile;
  }
  private prepareRows(team: Team, intent: string, members: MemberInput[], purpose: LaunchPurpose): Launch[] {
    for (const member of members) {
      if (this.env.liveAttempt(member.agent)) continue;
      const profileId = this.profileFor(member);
      const profile = this.env.teamsBlueprint!.launchProfiles![profileId];
      const now = Date.now();
      this.env.database.run(`INSERT INTO launches(id,intent,team,agent,purpose,profile,name,pane,state,requested_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`, randomUUID(), intent, team.id, member.agent, purpose, profileId,
        launchName(team.name, member.agent, this.isHumanFacing(member.role)), profile.pane ?? '', 'requested', now, now);
    }
    return this.rows(intent);
  }
  private role(team: string, agent: string): string | undefined {
    return (this.env.database.get('SELECT role FROM team_members WHERE team=? AND agent=?', team, agent) as
      { role?: string } | undefined)?.role;
  }
  // One free pane per unbound member, recorded once in the launch row. Provisioning
  // runs before `agent start`, so every failure is definite and never retried.
  private provision(row: Launch, profile: LaunchProfile, page?: TabPage): string {
    let provision: PaneProvision;
    try {
      const team = this.env.team(row.team);
      const effective = this.resolveProfile(profile);
      const base = tabLabel(team.name, this.isHumanFacing(this.role(row.team, row.agent)), effective);
      const label = page && page.total > 1 ? base + '-' + (page.page + 1) + '-of-' + page.total : base;
      provision = this.env.paneProvider.provide(row.team, label,
        { newTab: effective.newTab || Boolean(page && page.page > 0 && page.first),
          cwd: effective.cwd, env: this.env.launchEnv });
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown provisioning error';
      throw new LaunchError('Pane provisioning failed: ' + detail.slice(0, 512), false);
    }
    if (!PANE_ID.test(provision.pane) || !TAB_ID.test(provision.tab)) {
      throw new LaunchError('Pane provider returned no usable pane or tab id.', false);
    }
    const changed = this.env.database.run(
      "UPDATE launches SET pane=?,updated_at=? WHERE id=? AND pane='' AND state='requested'", provision.pane, Date.now(), row.id);
    requireThat(Number(changed.changes) === 1, 'CONFLICT', 'Launch pane is already recorded.');
    // 3f: append-only record of what this project created, so termination can close
    // exactly those panes/tabs and nothing else.
    this.env.database.run('INSERT INTO provisioned_panes(team,agent,pane,tab,created_at) VALUES(?,?,?,?,?)',
      row.team, row.agent, provision.pane, provision.tab, Date.now());
    return provision.pane;
  }
  recordCreate(actor: string, team: Team, template: string, members: MemberInput[],
    launch: boolean): { intent: string; launches: Launch[] } {
    if (!launch) {
      const intent = this.recordIntent(team.id, template, members, actor, 'reconciled', 'active');
      return { intent, launches: [] };
    }
    const intent = this.recordIntent(team.id, template, members, actor, 'launch_requested', null);
    const launches = this.prepareRows(team, intent, members, 'create');
    if (launches.length === 0) {
      this.env.database.run('UPDATE creation_intents SET state=?,reconciled_outcome=? WHERE id=?',
        'reconciled', 'success', intent);
    }
    return { intent, launches: this.rows(intent) };
  }
  recordScale(actor: string, team: Team, template: string, member: MemberInput,
    launch: boolean): { intent: string; launches: Launch[] } | undefined {
    if (!launch) return undefined;
    const intent = this.recordIntent(team.id, template, [member], actor, 'launch_requested', null);
    const launches = this.prepareRows(team, intent, [member], 'scale');
    if (launches.length === 0) {
      this.env.database.run('UPDATE creation_intents SET state=?,reconciled_outcome=? WHERE id=?',
        'reconciled', 'success', intent);
    }
    return { intent, launches: this.rows(intent) };
  }
  private ensureMembers(team: Team, members: MemberInput[]): void {
    const now = Date.now();
    for (const member of members) {
      if (this.env.database.get('SELECT agent FROM team_members WHERE team=? AND agent=?', team.id, member.agent)) continue;
      this.env.database.run('INSERT INTO team_members(team,agent,role,profile,joined_at) VALUES(?,?,?,?,?)',
        team.id, member.agent, member.role, member.profile ?? null, now);
    }
  }
  private permissionFor(actor: string, intent: CreationIntent, purpose: LaunchPurpose): void {
    if (purpose === 'scale') this.env.requireScale(actor, this.env.team(intent.team));
    else this.env.requireCompose(actor, intent.template);
  }
  assertPermission(actor: string, intentId: string): void {
    const intent = this.intent(intentId);
    this.permissionFor(actor, intent, this.rows(intent.id)[0]?.purpose ?? 'create');
  }
  launch(actor: string, request: TeamLaunch): OrgMutationResult {
    return this.env.mutate(actor, request, () => this.assertPermission(actor, request.intent),
      () => this.prepare(actor, request));
  }
  reconcile(actor: string, request: TeamReconcile): OrgMutationResult {
    return this.env.mutate(actor, request, () => {
      if (this.env.isOwner(actor)) return
      // A delegate reconciles only the intent it created, and only with current
      // compose/scale authority for that intent's purpose.
      const intent = this.intent(request.intent)
      requireThat(intent.proposedBy === actor, 'DENIED',
        'Only the intent creator or owner may reconcile this launch.')
      this.permissionFor(actor, intent, this.rows(intent.id)[0]?.purpose ?? 'create')
    }, () => this.reconcileWork(actor, request));
  }
  prepare(actor: string, request: TeamLaunch): OrgMutationResult {
    requireThat(this.env.teamsBlueprint, 'DENIED', 'No owner blueprint is active.');
    const intent = this.intent(request.intent);
    const rows = this.rows(intent.id);
    const purpose: LaunchPurpose = rows[0]?.purpose ?? 'create';
    this.permissionFor(actor, intent, purpose);
    requireThat(intent.state !== 'reconciled', 'CONFLICT',
      'Creation intent is already reconciled: this team is already created. Launch applies to a proposed ' +
      'intent or to team.compose with launch:true; to start this team now, drain -> retire -> archive it ' +
      'and compose again.');
    requireThat(!rows.some(row => row.state === 'launching' || row.state === 'uncertain'),
      'CONFLICT', 'Uncertain launch must be reconciled before any retry.');
    const team = this.env.team(intent.team);
    requireThat(['proposed', 'forming', 'active'].includes(team.state), 'CONFLICT',
      'Only a proposed, forming or active team can start launches.');
    // A launch spends a seat. Only a row-less (legacy/hand-crafted) intent creates rows
    // here; with rows present, prepare launches the requested ones, whose seats are already
    // counted — counting failed or already-ended members again would refuse a valid retry.
    const seats = seatAgents(this.env.database);
    const unseated = rows.length === 0 ? intent.members.filter(member => !seats.has(member.agent)).length : 0;
    const reserve = this.env.isOwner(actor) ? this.env.limits.reservedAttempts : 0;
    requireThat(seats.size + unseated <= this.env.limits.maxActiveAttempts + reserve, 'LIMIT',
      'Active-attempt limit reached; ' + seats.size + ' seat(s) already committed.');
    if (team.state === 'proposed') {
      this.ensureMembers(team, intent.members);
      assertTeamTransition('proposed', 'forming');
      this.env.database.run('UPDATE teams SET state=? WHERE id=?', 'forming', team.id);
    }
    this.env.database.run('UPDATE creation_intents SET state=?,reconciled_outcome=NULL WHERE id=?',
      'launch_requested', intent.id);
    const launches = rows.length ? rows :
      this.prepareRows(team, intent.id, intent.members, purpose);
    this.env.history(team.id, 'launch_requested', 'intent ' + intent.id, actor, request);
    if (launches.length === 0) this.finalizeIntent(intent.id);
    return { accepted: true, op: 'team.launch', id: intent.id, team: this.env.team(team.id),
      intent: intent.id, launches };
  }
  private markLaunching(row: Launch): boolean {
    const changed = this.env.database.run(
      "UPDATE launches SET state='launching',updated_at=? WHERE id=? AND state='requested'", Date.now(), row.id);
    return Number(changed.changes) === 1;
  }
  private settle(row: Launch, state: 'launching' | 'launched' | 'uncertain' | 'failed', detail: string,
    observed?: { name: string; pane: string }, expected: Launch['state'] = row.state,
    failureSource: Launch['failureSource'] = null): boolean {
    const changed = this.env.database.run(
      'UPDATE launches SET state=?,failure_source=?,observed_name=?,observed_pane=?,detail=?,updated_at=? WHERE id=? AND state=?',
      state, failureSource, observed?.name ?? row.observedName, observed?.pane ?? row.observedPane, detail, Date.now(), row.id, expected);
    return Number(changed.changes) === 1;
  }
  private finalizeIntent(intentId: string): void {
    const intent = this.intent(intentId);
    const rows = this.rows(intentId);
    if (rows.some(row => ['requested', 'launching', 'uncertain'].includes(row.state))) {
      this.env.database.run('UPDATE creation_intents SET state=?,reconciled_outcome=NULL WHERE id=?',
        'launch_requested', intentId);
      return;
    }
    const failed = rows.some(row => row.state === 'failed');
    this.env.database.run('UPDATE creation_intents SET state=?,reconciled_outcome=? WHERE id=?',
      'reconciled', failed ? 'failed' : 'success', intentId);
    if (failed) return;
    const team = this.env.team(intent.team);
    requireThat(['proposed', 'forming', 'active'].includes(team.state), 'CONFLICT',
      'Only a proposed, forming or active team can start launches.');
    if (team.state === 'proposed') {
      this.ensureMembers(team, intent.members);
      assertTeamTransition('proposed', 'forming');
      this.env.database.run('UPDATE teams SET state=? WHERE id=?', 'forming', team.id);
    }
    if (team.state === 'forming' || team.state === 'proposed') {
      assertTeamTransition('forming', 'active');
      this.env.database.run('UPDATE teams SET state=? WHERE id=?', 'active', team.id);
    }
  }
  // Existing non-human-facing panes decide the next page when a team is scaled.
  // The existing tabs must be relabelled so every page carries the same x-of-y total.
  private openWorkerPanes(team: string): Array<{ agent: string; tab: string }> {
    const rows = this.env.database.all(
      'SELECT agent,tab FROM provisioned_panes WHERE team=? AND closed_at IS NULL ORDER BY created_at,rowid', team) as
      Array<{ agent: string; tab: string }>;
    return rows.filter(row => !this.isHumanFacing(this.role(team, String(row.agent))));
  }
  private relabelPages(plan: PageRelabel): void {
    plan.tabs.forEach((tab, index) => this.env.paneProvider.renameTab(tab,
      plan.base + '-' + (index + 1) + '-of-' + plan.total));
  }
  finish<T extends { ok: true; result?: OrgMutationResult }>(envelope: T): T {
    const result = envelope.result;
    if (!result?.launches?.length) return envelope;
    const intents = new Set<string>();
    const pages = new Map<string, TabPage>();
    const relabels = new Map<string, PageRelabel>();
    for (const teamId of new Set(result.launches.map(launch => launch.team))) {
      const team = this.env.team(teamId);
      const existing = this.openWorkerPanes(teamId);
      const pending = result.launches.filter(launch => launch.team === teamId &&
        this.row(launch.id).state === 'requested');
      const pendingWorkers = pending.filter(row => !this.isHumanFacing(this.role(teamId, row.agent)));
      const total = Math.max(1, Math.ceil((existing.length + pendingWorkers.length) / 4));
      pendingWorkers.forEach((row, index) => {
        const position = existing.length + index;
        pages.set(row.id, { page: Math.floor(position / 4), total, first: position % 4 === 0 });
      });
      const profile = this.env.teamsBlueprint?.launchProfiles?.[pendingWorkers[0]?.profile ?? ''];
      if (total > 1 && existing.length && profile) relabels.set(teamId,
        { total, tabs: [...new Set(existing.map(row => row.tab))], base: tabLabel(team.name, false, profile) });
    }
    // Claim every requested row before provisioning any of them. A peer pump
    // must not be able to age a later row while an earlier row is provisioning.
    const claimedAt = Date.now();
    for (const launch of result.launches) {
      if (this.row(launch.id).state === 'requested')
        this.env.database.run("UPDATE launches SET updated_at=?,claimed_at=? WHERE id=? AND state='requested'",
          claimedAt, claimedAt, launch.id);
    }
    const relabelled = new Set<string>();
    for (const launch of result.launches) {
      intents.add(launch.intent);
      const current = this.row(launch.id);
      if (current.state !== 'requested') continue;
      let expected: Launch['state'] = 'requested';
      try {
        const profileId = current.profile;
        const profile = this.env.teamsBlueprint?.launchProfiles?.[profileId];
        requireThat(profile, 'INVALID_REQUEST', 'Launch profile is no longer owner-approved.');
        const relabel = relabels.get(current.team);
        if (relabel && !relabelled.has(current.team)) {
          this.relabelPages(relabel);
          relabelled.add(current.team);
        }
        const effective = this.resolveProfile(profile);
        const pane = current.pane || this.provision(current, effective, pages.get(current.id));
        if (!this.markLaunching(current)) continue;
        expected = 'launching';
        const observed = this.env.launcher.launch({ name: current.name, profileId, profile: effective, pane,
          agent: current.agent, root: this.env.root });
        if (observed.status === 'launching') {
          this.settle(current, 'launching', 'Herdr launch accepted; awaiting exact pane observation.', undefined, 'launching');
        } else {
          this.settle(current, 'launched', 'Launched ' + observed.status + '.', observed, 'launching');
        }
      } catch (error) {
        const uncertain = error instanceof LaunchError && error.uncertain;
        const detail = error instanceof Error ? error.message.slice(0, 2048) : 'Launch failed.';
        this.settle(current, uncertain ? 'uncertain' : 'failed', detail, undefined, expected, 'definite');
      }
    }
    for (const intent of intents) this.finalizeIntent(intent);
    const launches = [...intents].flatMap(intent => this.rows(intent));
    const team = result.team ? this.env.team(result.team.id) : undefined;
    return { ...envelope, result: { ...result, ...(team ? { team } : {}),
      intent: intents.size === 1 ? [...intents][0] : result.intent, launches } };
  }
  // Observe detached/ambiguous launches without making the caller wait. This is
  // the only place that promotes a real Herdr launch to launched; a read failure
  // leaves the row untouched for the next pump tick.
  observeLaunches(now = Date.now()): number {
    const observe = this.env.launcher.observe;
    if (!observe) return 0;
    const rows = (this.env.database.all(
      "SELECT id FROM launches WHERE state IN ('requested','launching','uncertain') ORDER BY updated_at") as
      Array<{ id: string }>).map(row => this.row(String(row.id)));
    let changed = 0;
    for (const row of rows) {
      const profile = this.env.teamsBlueprint?.launchProfiles?.[row.profile];
      if (!profile) continue;
      const age = Math.max(0, now - row.updatedAt);
      const grace = profile.timeoutMs + 5000;
      // A requested row has no external effect yet. Do not perform a Herdr read
      // for it; it is safe to fail only when no pane was recorded (the caller
      // died before provisioning) and the request deadline passed. A requested
      // row with a recorded pane belongs to finish() and is left to its owner.
      if (row.state === 'requested') {
        const claimedAge = row.claimedAt === null ? age : Math.max(0, now - row.claimedAt);
        if (!row.pane && (row.claimedAt === null ? age >= grace : claimedAge >= grace * 2) && this.settle(row, 'failed',
          'Launch request was never handed to Herdr; pane ' + row.pane + ' remains unclaimed.',
          undefined, 'requested', 'inferred')) {
          this.finalizeIntent(row.intent);
          changed += 1;
        }
        continue;
      }
      let observed: LaunchObservation | undefined;
      try {
        observed = this.env.launcher.observe!({ name: row.name, profileId: row.profile, profile, pane: row.pane,
          agent: row.agent, root: this.env.root });
      } catch { continue; }
      if (observed) {
        if (this.settle(row, 'launched', 'Observed launched ' + observed.status + '.', observed, row.state, null)) {
          this.finalizeIntent(row.intent);
          changed += 1;
        }
        continue;
      }
      if (row.state === 'launching' && age >= grace) {
        if (this.settle(row, 'uncertain',
          'No agent observed within the launch deadline; reconcile pane ' + row.pane + ' by exact name.',
          undefined, 'launching', 'inferred')) {
          this.finalizeIntent(row.intent);
          changed += 1;
        }
      } else if (row.state === 'uncertain' && age >= grace) {
        // Herdr successfully reported no matching agent and the grace period has
        // expired. This releases the intent without inventing a live process; a
        // later manual success reconcile may still override this inferred failure.
        if (this.settle(row, 'failed',
          'No agent observed after the launch deadline; pane ' + row.pane + ' remains unclaimed.',
          undefined, 'uncertain', 'inferred')) {
          this.finalizeIntent(row.intent);
          changed += 1;
        }
      }
    }
    return changed;
  }
  private findReconcile(rows: Launch[], request: TeamReconcile): Launch | undefined {
    if (request.outcome === 'success') {
      requireThat(request.observedName || request.observedPane, 'INVALID_REQUEST',
        'Success reconciliation requires an observed Herdr name or pane.');
      const matches = rows.filter(row =>
        request.observedName ? row.name === request.observedName : row.pane === request.observedPane);
      requireThat(matches.length === 1, 'CONFLICT',
        'Observed identity must map to exactly one launch in this creation intent.');
      return matches[0];
    }
    const agent = request.agent ?? (rows.length === 1 ? rows[0].agent : undefined);
    requireThat(agent, 'INVALID_REQUEST', 'Failed reconciliation requires the launch agent.');
    return rows.find(row => row.agent === agent);
  }
  private reconcileWork(actor: string, request: TeamReconcile): OrgMutationResult {
    const intent = this.intent(request.intent);
    const rows = this.rows(intent.id);
    requireThat(rows.length, 'CONFLICT', 'Creation intent has no launch rows to reconcile.');
    const row = this.findReconcile(rows, request);
    requireThat(row, 'CONFLICT', 'Observed identity does not map to this creation intent.');
    const inferredFailure = row.state === 'failed' && row.failureSource === 'inferred';
    requireThat(intent.state !== 'reconciled' || (request.outcome === 'success' && inferredFailure),
      'CONFLICT', 'Creation intent is already reconciled.');
    if (request.outcome === 'success') {
      requireThat(row.state !== 'failed' || inferredFailure, 'CONFLICT',
        'A definite failed launch cannot be reconciled as success.');
      requireThat(this.settle(row, 'launched', (request.evidence ?? 'Observed launch reconciled.').slice(0, 2048), {
        name: request.observedName ?? row.name, pane: request.observedPane ?? row.pane,
      }, row.state, null), 'CONFLICT', 'Launch state changed; re-read before reconciling.');
    } else {
      requireThat(this.settle(row, 'failed', (request.evidence ?? 'Launch reconciled as failed.').slice(0, 2048),
        undefined, row.state, 'definite'), 'CONFLICT', 'Launch state changed; re-read before reconciling.');
    }
    this.finalizeIntent(intent.id);
    this.env.history(intent.team, 'launch_reconciled',
      request.outcome + ' intent ' + intent.id, actor, request);
    return { accepted: true, op: 'team.reconcile', id: intent.id, team: this.env.team(intent.team),
      intent: intent.id, launches: this.rows(intent.id) };
  }
  page(request: LaunchPage) {
    const params: Array<string | number> = [];
    let where = 'id>?';
    params.push(request.after ?? '');
    if (request.intent) { where += ' AND intent=?'; params.push(request.intent); }
    params.push(request.limit + 1);
    const rows = this.env.database.all('SELECT id FROM launches WHERE ' + where + ' ORDER BY id LIMIT ?', ...params) as
      Array<{ id: string }>;
    const window = rows.slice(0, request.limit);
    return { items: window.map(row => this.row(String(row.id))),
      next: rows.length > request.limit ? window.at(-1)!.id : null };
  }
  assertRetirable(team: string): void {
    const pending = this.env.database.get(
      "SELECT id FROM launches WHERE team=? AND state IN ('requested','launching','uncertain') LIMIT 1", team);
    requireThat(!pending, 'CONFLICT', 'Unreconciled launches must be resolved before retirement.');
  }
}
