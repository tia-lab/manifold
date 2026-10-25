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
interface OpenPane {
  agent: string;
  pane: string;
  tab: string;
}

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
  // Closes only this team's provisioned panes, plus a tab only when no other team
  // still has an open provisioned pane in it. Idempotent: already closed rows are
  // never offered to the terminator again.
  close(actor: string, request: { requestId: string }, team: string): CloseTarget {
    const rows = this.open(team);
    if (rows.length === 0) return { panes: [], tabs: [] };
    const state = this.env.database.get('SELECT state FROM teams WHERE id=?', team) as { state?: string } | undefined;
    requireThat(state?.state === 'retired', 'CONFLICT',
      'Sessions are closed only after the team reached the safe release boundary.');
    for (const row of rows) requireThat(!this.env.liveAttempt(row.agent), 'CONFLICT',
      'Member ' + row.agent + ' still has a live attempt; release it before retiring.');
    const panes = rows.map(row => row.pane);
    const tabs = [...new Set(rows.map(row => row.tab))].filter(tab => !this.env.database.get(
      'SELECT pane FROM provisioned_panes WHERE tab=? AND team<>? AND closed_at IS NULL LIMIT 1', tab, team));
    try { this.env.terminator.close({ panes, tabs }); } catch (error) {
      const detail = error instanceof Error ? error.message : 'unknown termination error';
      throw new ManifoldError('STORAGE_UNAVAILABLE',
        'Session termination failed; nothing is recorded as closed: ' + detail.slice(0, 512));
    }
    const now = Date.now();
    for (const row of rows) {
      const changed = this.env.database.run(
        'UPDATE provisioned_panes SET closed_at=?,closed_by=?,close_request=? WHERE team=? AND pane=? AND closed_at IS NULL',
        now, actor, request.requestId, team, row.pane);
      requireThat(Number(changed.changes) === 1, 'CONFLICT', 'Provisioned pane was already closed.');
    }
    return { panes, tabs };
  }
}
