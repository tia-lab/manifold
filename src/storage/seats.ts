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
  all(sql: string): Array<Record<string, unknown>>;
}

export function seatAgents(database: SeatReader): Set<string> {
  return new Set(database.all(SEAT_SQL).map(row => String(row.agent)));
}
