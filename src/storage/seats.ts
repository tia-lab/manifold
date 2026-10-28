// One projection of "who occupies an activation seat", shared by composition and binding.
// A seat is held by: a live attempt, a launch still in flight (requested/launching), a
// launch whose outcome is unknown (uncertain) or a launched row that has not bound yet.
// A launched/uncertain row only *holds* a seat while no attempt started after it was
// requested: once the agent has bound, the attempt is the seat, and when that attempt ends
// the seat is free again. Without this the rows accumulate forever and lock the pool out.
export const SEAT_SQL = "SELECT agent FROM attempts WHERE ended_at IS NULL" +
  " UNION SELECT agent FROM launches WHERE state IN ('requested','launching')" +
  " UNION SELECT l.agent FROM launches l WHERE l.state IN ('launched','uncertain')" +
  ' AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.agent=l.agent AND a.started_at >= l.requested_at)';

export interface SeatReader {
  all(sql: string, ...args: unknown[]): Array<Record<string, unknown>>;
}

export function seatAgents(database: SeatReader): Set<string> {
  return new Set(database.all(SEAT_SQL).map(row => String(row.agent)));
}

// Liveness for assignment, distinct from the seat projection: an in-flight launch is
// reachable, but a never-bound launch older than the window is not. The ISSUE that
// motivated this ("launched idle" rows ~19h old accepted as assignees) must be refused.
export const LAUNCH_PENDING_MS = 120_000
export type AssigneeState = 'live' | 'pending' | 'unreconciled' | 'dead'

export interface LivenessReader extends SeatReader {
  get(sql: string, ...args: unknown[]): Record<string, unknown> | undefined;
}

export function assigneeState(database: LivenessReader, agent: string, now = Date.now()): AssigneeState {
  if (database.get('SELECT id FROM attempts WHERE agent=? AND ended_at IS NULL', agent)) return 'live'
  const launches = database.all(
    'SELECT state,requested_at FROM launches WHERE agent=? ORDER BY requested_at DESC', agent)
  let pending = false, unreconciled = false
  for (const row of launches) {
    const state = String(row.state), requestedAt = Number(row.requested_at ?? 0)
    if (state === 'launched' || state === 'uncertain') {
      // Consumed by an attempt at/after the request: that attempt is the liveness answer.
      if (database.get('SELECT id FROM attempts WHERE agent=? AND started_at >= ?', agent, requestedAt)) continue
    } else if (state !== 'requested' && state !== 'launching') continue
    if (now - requestedAt <= LAUNCH_PENDING_MS) pending = true
    else unreconciled = true
  }
  return pending ? 'pending' : unreconciled ? 'unreconciled' : 'dead'
}

export function reachable(database: LivenessReader, agent: string, now = Date.now()): boolean {
  const state = assigneeState(database, agent, now)
  return state === 'live' || state === 'pending'
}

export function unreconciledAgents(database: LivenessReader, now = Date.now()): string[] {
  const agents = new Set(database.all(
    "SELECT DISTINCT agent FROM launches WHERE state IN ('requested','launching','launched','uncertain')",
  ).map(row => String(row.agent)))
  return [...agents].filter(agent => assigneeState(database, agent, now) === 'unreconciled').sort()
}
