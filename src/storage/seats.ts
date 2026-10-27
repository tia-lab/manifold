// One projection of "who occupies an activation seat", shared by composition and binding.
// A seat is held by: a live attempt, a launch still in flight (requested/launching), a
// launch whose outcome is unknown (uncertain) or a launched row that has not bound yet.
export const SEAT_SQL = "SELECT agent FROM attempts WHERE ended_at IS NULL" +
  " UNION SELECT agent FROM launches WHERE state IN ('requested','launching','uncertain')" +
  " UNION SELECT agent FROM launches WHERE state='launched'" +
  ' AND agent NOT IN (SELECT agent FROM attempts WHERE ended_at IS NULL)';

export interface SeatReader {
  all(sql: string): Array<Record<string, unknown>>;
}

export function seatAgents(database: SeatReader): Set<string> {
  return new Set(database.all(SEAT_SQL).map(row => String(row.agent)));
}
