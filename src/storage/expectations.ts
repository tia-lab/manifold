import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import { requireThat } from '../errors.ts';
import { expectationDeadline } from '../coordination.ts';
import type { Database } from './database.ts';
import type { AwaitedPhase, Deadlines } from '../types/org.ts';
import { ExpectationSchema } from '../types/org.ts';
import type { WatchdogBatch } from '../watchdog.ts';

export interface ExpectationEnvironment {
  database: Database;
  parse<T>(schema: ZodType<T>, value: unknown): T;
  deadlines: () => Deadlines;
}

export class ExpectationStore {
  private readonly env: ExpectationEnvironment;
  constructor(env: ExpectationEnvironment) { this.env = env; }
  private create(owner: string, assignment: string, phase: AwaitedPhase, now: number, override?: number): void {
    const deadlines = this.env.deadlines();
    requireThat(override === undefined || override <= deadlines.maxDeadlineMs,
      'LIMIT', 'deadlineMs exceeds the blueprint maximum.');
    this.env.database.run('INSERT INTO expectations(id,owner,assignment,awaited_phase,deadline,state,created_at,resolved_at) VALUES(?,?,?,?,?,?,?,?)',
      randomUUID(), owner, assignment, phase, expectationDeadline(deadlines, phase, now, override), 'waiting', now, null);
  }
  // resolved_at=0 is the durable "fulfilled but not yet surfaced" marker; the
  // acknowledge replaces it with a timestamp. No schema change is required.
  private fulfill(assignment: string, phase: AwaitedPhase): void {
    this.env.database.run("UPDATE expectations SET state='fulfilled',resolved_at=0 WHERE assignment=? AND awaited_phase=? AND state!='fulfilled'",
      assignment, phase);
  }
  private close(assignment: string): void {
    this.env.database.run("UPDATE expectations SET state='fulfilled',resolved_at=0 WHERE assignment=? AND state!='fulfilled'",
      assignment);
  }
  onAssign(owner: string, assignment: string, now: number, override?: number): void {
    this.create(owner, assignment, 'reported', now, override);
  }
  onReport(assignment: string, assignee: string, now: number): void {
    this.fulfill(assignment, 'reported');
    this.create(assignee, assignment, 'finalized', now);
  }
  onRework(assignment: string, assigner: string, now: number): void {
    this.fulfill(assignment, 'finalized');
    this.create(assigner, assignment, 'reported', now);
  }
  onFinalize(assignment: string, assigner: string, now: number): void {
    this.fulfill(assignment, 'finalized');
    this.create(assigner, assignment, 'completion_sent', now);
  }
  onComplete(assignment: string, assignee: string, now: number): void {
    this.fulfill(assignment, 'completion_sent');
    this.create(assignee, assignment, 'completed', now);
  }
  onCompleted(assignment: string, _now: number): void { this.fulfill(assignment, 'completed'); }
  onClose(assignment: string, _now: number): void { this.close(assignment); }
  watchdog(owner: string, now: number): WatchdogBatch {
    return this.env.database.transaction(() => {
      this.env.database.run("UPDATE expectations SET state='escalated' WHERE owner=? AND state='waiting' AND deadline<=?",
        owner, now);
      const items = (this.env.database.all(`SELECT e.* FROM expectations e JOIN assignments a ON a.id=e.assignment
        WHERE e.owner=? AND (
          (e.state='escalated' AND e.resolved_at IS NULL)
          OR (e.state='fulfilled' AND e.awaited_phase=a.state AND e.resolved_at=0 AND e.rowid=(SELECT MAX(x.rowid) FROM expectations x
            WHERE x.assignment=e.assignment AND x.awaited_phase=e.awaited_phase AND x.owner=e.owner)))
        ORDER BY COALESCE(e.resolved_at,e.created_at) DESC,e.id DESC LIMIT 256`, owner) as Array<Record<string, unknown>>)
        .map(row => this.env.parse(ExpectationSchema, {
          id: row.id, owner: row.owner, assignment: row.assignment, awaitedPhase: row.awaited_phase,
          deadline: row.deadline, state: row.state, createdAt: row.created_at, resolvedAt: row.resolved_at,
        }));
      const surfaced = items.filter(item => item.state === 'escalated' || item.state === 'fulfilled').map(item => item.id);
      if (surfaced.length) Object.defineProperty(items, 'acknowledge', { enumerable: false,
        value: () => this.env.database.transaction(() => {
          for (const id of surfaced) this.env.database.run(
            "UPDATE expectations SET resolved_at=? WHERE id=? AND ((state='escalated' AND resolved_at IS NULL) OR (state='fulfilled' AND resolved_at=0))",
            now, id);
        })});
      return items;
    });
  }
}
