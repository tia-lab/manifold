import { LaunchError, ManifoldError, requireThat } from '../errors.ts';
import type { Database } from './database.ts';
import type { CloseTarget, SessionTerminator } from '../types/org.ts';

// Slice 3f: shrink must reclaim real terminal capacity, but only for panes and
// tabs Manifold itself provisioned, and only after the safe release boundary.
export interface TerminationEnvironment {
  database: Database;
  terminator: SessionTerminator;
  liveAttempt(agent: string): boolean;
}
export interface OpenPane {
  agent: string;
  pane: string;
  tab: string;
}
export type AttemptOutcome = 'ended' | 'released-by-session' | 'unverified' | 'none'
export interface MemberReleasePlan {
  target: CloseTarget;
  attempt?: string;
}
export interface ReleasedAttempt {
  agent: string;
  attempt: string;
}
export interface TerminationPlan {
  rows: OpenPane[];
  attempts: ReleasedAttempt[];
  target: CloseTarget;
}
export interface ClosureRecord {
  target: CloseTarget;
  coordinatorEnded: number;
  alreadyEnded: number;
}

// An absence code is evidence only when it names the target we asked to close.
// Unknown, permission and control-path failures therefore stay fail-closed.
const ABSENCE_CODE = {
  pane: /(?:"code"\s*:\s*"|\b)pane_not_found\b/i,
  tab: /(?:"code"\s*:\s*"|\b)tab_not_found\b/i,
};
const absenceFor = (error: unknown, kind: 'pane' | 'tab', id: string): boolean => {
  if (!(error instanceof Error) || !ABSENCE_CODE[kind].test(error.message)) return false;
  const named = /(?:pane|tab)\s+([A-Za-z0-9]+:[pt][A-Za-z0-9]+)\s+not found/i.exec(error.message);
  return named?.[1] === id;
};
const isAbsence = (error: unknown, target: CloseTarget): boolean =>
  target.panes.some(pane => absenceFor(error, 'pane', pane)) ||
  target.tabs.some(tab => absenceFor(error, 'tab', tab));
const terminationFailure = (error: unknown): ManifoldError => {
  const detail = error instanceof Error ? error.message : 'unknown termination error';
  return new ManifoldError('STORAGE_UNAVAILABLE',
    'Session termination failed; nothing is recorded as closed: ' + detail.slice(0, 512));
};

export const NO_TERMINATOR: SessionTerminator = {
  close: () => { throw new LaunchError('No session terminator is configured.', false); },
};

export class TerminationService {
  private readonly env: TerminationEnvironment;
  constructor(env: TerminationEnvironment) { this.env = env; }

  private open(team: string): OpenPane[] {
    return this.env.database.all(
      'SELECT agent,pane,tab FROM provisioned_panes WHERE team=? AND closed_at IS NULL ORDER BY pane', team,
    ).map(row => ({ agent: String(row.agent), pane: String(row.pane), tab: String(row.tab) }));
  }
  // Append-only record of a pane this project created for a team member.
  record(team: string, agent: string, provision: { pane: string; tab: string }): void {
    this.env.database.run(
      'INSERT INTO provisioned_panes(team,agent,pane,tab,created_at) VALUES(?,?,?,?,?)',
      team, agent, provision.pane, provision.tab, Date.now(),
    );
  }
  // Read the durable candidate set and guards. Callers run this inside their
  // decision transaction; it performs no external process calls.
  plan(team: string): TerminationPlan {
    const rows = this.open(team);
    const provisioned = new Set(rows.map(row => row.agent));
    if (rows.length === 0) return { rows, attempts: [], target: { panes: [], tabs: [] } };
    // W11: another team may hold an open row for the same pane id. Closing it
    // would destroy a foreign session and record a closure that is not ours.
    const sharedPane = rows.find(row => this.env.database.get(
      'SELECT team FROM provisioned_panes WHERE pane=? AND team<>? AND closed_at IS NULL LIMIT 1', row.pane, team));
    requireThat(!sharedPane, 'CONFLICT',
      'A provisioned pane is also open for another team; refusing to close it or record a false closure.');
    const state = this.env.database.get('SELECT state FROM teams WHERE id=?', team) as { state?: string } | undefined;
    requireThat(state?.state === 'draining', 'CONFLICT',
      'Sessions are closed only for a team at the draining release boundary.');
    const attempts = [...provisioned].flatMap(agent => {
      const row = this.env.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent) as
        | { id?: string } | undefined;
      return row?.id ? [{ agent, attempt: String(row.id) }] : [];
    }).sort((a, b) => a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0);
    const panes = rows.map(row => row.pane);
    const tabs = [...new Set(rows.map(row => row.tab))].filter(tab => !this.env.database.get(
      'SELECT pane FROM provisioned_panes WHERE tab=? AND team<>? AND closed_at IS NULL LIMIT 1', tab, team));
    return { rows, attempts, target: { panes, tabs } };
  }

  // --- Member release (scale-down) -------------------------------------------------
  // Guarded candidate set for one member. Runs inside the caller's decision
  // transaction and performs no external process calls.
  planMember(team: string, agent: string, actor: string): MemberReleasePlan {
    requireThat(!this.env.database.get(
      "SELECT id FROM launches WHERE team=? AND agent=? AND state IN ('requested','launching','uncertain')", team, agent),
      'CONFLICT', 'Member has an unresolved launch; reconcile it before scaling down.')
    // The contract releases *this member's* panes and tabs, so a duplicate open row is
    // planned and closed too instead of leaving an orphan behind a manual reconciliation.
    const rows = this.env.database.all(
      'SELECT pane,tab FROM provisioned_panes WHERE team=? AND agent=? AND closed_at IS NULL ORDER BY pane', team, agent,
    ) as Array<{ pane?: string; tab?: string }>;
    const live = this.env.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent) as
      | { id?: string } | undefined;
    // A live member with no Manifold pane would be silently orphaned by a release.
    if (rows.length === 0) {
      requireThat(!live?.id, 'CONFLICT',
        'Member has a live attempt not provisioned by Manifold; stop it before scaling down.')
      return { target: { panes: [], tabs: [] } }
    }
    const panes = rows.map(row => String(row.pane));
    for (const pane of panes)
      requireThat(!this.env.database.get(
        'SELECT team FROM provisioned_panes WHERE pane=? AND team<>? AND closed_at IS NULL LIMIT 1', pane, team),
        'CONFLICT', 'A provisioned pane is also open for another team; refusing to close it or record a false closure.');
    const tabs = [...new Set(rows.map(row => String(row.tab ?? '')).filter(Boolean))].filter(tab => !this.env.database.get(
      'SELECT pane FROM provisioned_panes WHERE tab=? AND team<>? AND closed_at IS NULL LIMIT 1', tab, team));
    // Never end the caller's own session from inside its own request.
    const caller = this.env.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', actor) as
      | { id?: string } | undefined
    requireThat(!(caller?.id && live?.id && String(caller.id) === String(live.id)), 'CONFLICT',
      "Refusing to end the caller's own live attempt during scale-down; hand off and stop this session instead.")
    return { target: { panes, tabs }, ...(live?.id ? { attempt: String(live.id) } : {}) };
  }
  // Record transaction for one member: close the pane, end the attempt, audit.
  recordMemberClosed(actor: string, request: { requestId: string }, team: string, agent: string,
    plan: MemberReleasePlan): { closedPanes: number; closedTabs: number; attempt: AttemptOutcome } {
    // Read the durable planned attempt before the CAS closes the rows (which clears the
    // planned state the lookup depends on).
    const stored = this.env.database.get(
      "SELECT release_attempt FROM provisioned_panes WHERE team=? AND agent=? AND release_state='planned' LIMIT 1",
      team, agent) as { release_attempt?: string } | undefined
    let closedPanes = 0;
    for (const pane of plan.target.panes) {
      const changed = this.env.database.run(
        "UPDATE provisioned_panes SET closed_at=?,closed_by=?,close_request=?,release_state='closed',release_lease_until=NULL" +
        " WHERE team=? AND agent=? AND pane=? AND closed_at IS NULL AND release_state='planned'" +
        ' AND release_actor=? AND release_request=?',
        Date.now(), actor, request.requestId, team, agent, pane, actor, request.requestId);
      requireThat(Number(changed.changes) === 1, 'CONFLICT',
        'Provisioned pane was already closed or its release intent changed.');
      closedPanes += 1;
    }
    // The durable planned attempt makes a lost close window auditable: when this request
    // planned no attempt (the crash retry saw none), the stored one is disclosed or ended.
    const planned = plan.attempt ?? (stored?.release_attempt ? String(stored.release_attempt) : undefined)
    // A new live session for the member means the closed pane is not the session we would record.
    const live = this.env.database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent) as
      { id?: string } | undefined
    // A live attempt may only be the one the decision planned; anything else is a session that
    // appeared during the close (including a first-ever bind), which must not be recorded shut.
    requireThat(!live?.id || (plan.attempt !== undefined && String(live.id) === plan.attempt), 'CONFLICT',
      'Member has a new live session; nothing is recorded as closed.')
    let attempt: AttemptOutcome = planned ? 'unverified' : 'none'
    if (planned) {
      const changed = this.env.database.run(
        'UPDATE attempts SET ended_at=? WHERE id=? AND agent=? AND ended_at IS NULL', Date.now(), planned, agent);
      if (Number(changed.changes) === 1) {
        attempt = 'ended';
        this.recordRelease({ agent, attempt: planned }, team, actor, request.requestId, 'member release', Date.now());
      } else if (plan.attempt) {
        // The attempt ended during the close: the closed session released itself. Accept only
        // when the row exists (same agent); a missing row stays unverified.
        const row = this.env.database.get('SELECT ended_at FROM attempts WHERE id=? AND agent=?', plan.attempt, agent)
        if (row && row.ended_at !== null && row.ended_at !== undefined) attempt = 'released-by-session'
      }
    }
    return { closedPanes, closedTabs: plan.target.tabs.length, attempt };
  }

  // External process control only. Callers must invoke this outside every write
  // transaction; it performs no database writes.
  execute(plan: { target: CloseTarget }): CloseTarget {
    if (plan.target.panes.length === 0 && plan.target.tabs.length === 0) return plan.target;
    return this.closeWithAbsence(plan.target);
  }
  // Durable closure record. Callers run this inside the final write transaction,
  // after the team is marked retired and the external observations are known.
  recordClosed(actor: string, request: { requestId: string }, team: string, plan: TerminationPlan): ClosureRecord {
    const state = this.env.database.get('SELECT state FROM teams WHERE id=?', team) as { state?: string } | undefined;
    requireThat(state?.state === 'retired', 'CONFLICT',
      'Sessions are closed only after the team reached the safe release boundary.');
    const now = Date.now();
    for (const row of plan.rows) {
      const changed = this.env.database.run(
        'UPDATE provisioned_panes SET closed_at=?,closed_by=?,close_request=? WHERE team=? AND pane=? AND closed_at IS NULL',
        now, actor, request.requestId, team, row.pane);
      requireThat(Number(changed.changes) === 1, 'CONFLICT', 'Provisioned pane was already closed.');
    }
    let coordinatorEnded = 0, alreadyEnded = 0;
    for (const entry of plan.attempts) {
      const changed = this.env.database.run(
        'UPDATE attempts SET ended_at=? WHERE id=? AND agent=? AND ended_at IS NULL',
        now, entry.attempt, entry.agent);
      if (Number(changed.changes) === 1) {
        coordinatorEnded += 1;
        this.recordRelease(entry, team, actor, request.requestId, 'coordinator team retirement', now);
        continue;
      }
      // The session ended itself during execute. Audit it, but never rewrite its end.
      const attempt = this.env.database.get(
        'SELECT id,ended_at FROM attempts WHERE id=? AND agent=?', entry.attempt, entry.agent) as
        { id?: string; ended_at?: number | null } | undefined;
      requireThat(Boolean(attempt?.id) && typeof attempt!.ended_at === 'number', 'CONFLICT',
        'Member attempt was not ended during retirement; nothing recorded.');
      const operator = this.env.database.get(
        'SELECT agent FROM releases WHERE agent=? AND attempt=? LIMIT 1', entry.agent, entry.attempt);
      alreadyEnded += 1;
      this.recordRelease(entry, team, actor, request.requestId,
        operator ? 'operator release observed during coordinator retirement' : 'member attempt already ended during coordinator retirement', now);
    }
    return { target: plan.target, coordinatorEnded, alreadyEnded };
  }
  private recordRelease(entry: ReleasedAttempt, team: string, actor: string, requestId: string,
    reason: string, now: number): void {
    this.env.database.run(
      `INSERT INTO coordinator_releases(agent,attempt,team,released_by,request_id,reason,at)
       VALUES(?,?,?,?,?,?,?)`,
      entry.agent, entry.attempt, team, actor, requestId, reason, now);
  }
  // A batch close is the normal path. If Herdr reports that a target is already
  // absent, retry each target to establish which observations are real; only a
  // named absence may be recorded, and any other error still fails the whole call.
  private closeWithAbsence(target: CloseTarget): CloseTarget {
    try { this.env.terminator.close(target); return target; }
    catch (error) { if (!isAbsence(error, target)) throw terminationFailure(error); }
    for (const pane of target.panes) this.closeOne({ panes: [pane], tabs: [] }, 'pane', pane);
    for (const tab of target.tabs) this.closeOne({ panes: [], tabs: [tab] }, 'tab', tab);
    return target;
  }
  private closeOne(target: CloseTarget, kind: 'pane' | 'tab', id: string): void {
    try { this.env.terminator.close(target); }
    catch (error) { if (!absenceFor(error, kind, id)) throw terminationFailure(error); }
  }
}
