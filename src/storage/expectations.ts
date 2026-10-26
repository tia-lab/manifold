import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import { requireThat } from '../errors.ts';
import { expectationDeadline } from '../coordination.ts';
import type { Database } from './database.ts';
import type { AwaitedPhase, Deadlines, Expectation } from '../types/org.ts';
import { ExpectationSchema } from '../types/org.ts';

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
  private fulfill(assignment: string, phase: AwaitedPhase, now: number): void {
    this.env.database.run("UPDATE expectations SET state='fulfilled',resolved_at=COALESCE(resolved_at,?) WHERE assignment=? AND awaited_phase=? AND state!='fulfilled'",
      now, assignment, phase);
  }
  private close(assignment: string, now: number): void {
    this.env.database.run("UPDATE expectations SET state='fulfilled',resolved_at=COALESCE(resolved_at,?) WHERE assignment=? AND state!='fulfilled'",
      now, assignment);
  }
  onAssign(owner: string, assignment: string, now: number, override?: number): void {
    this.create(owner, assignment, 'reported', now, override);
  }
  onReport(assignment: string, assignee: string, now: number): void {
    this.fulfill(assignment, 'reported', now);
    this.create(assignee, assignment, 'finalized', now);
  }
  onFinalize(assignment: string, assigner: string, now: number): void {
    this.fulfill(assignment, 'finalized', now);
    this.create(assigner, assignment, 'completion_sent', now);
  }
  onComplete(assignment: string, assignee: string, now: number): void {
    this.fulfill(assignment, 'completion_sent', now);
    this.create(assignee, assignment, 'completed', now);
  }
  onCompleted(assignment: string, now: number): void { this.fulfill(assignment, 'completed', now); }
  onClose(assignment: string, now: number): void { this.close(assignment, now); }
  watchdog(owner: string, now: number): Expectation[] {
    return this.env.database.transaction(() => {
      this.env.database.run("UPDATE expectations SET state='escalated' WHERE owner=? AND state='waiting' AND deadline<=?",
        owner, now);
      return (this.env.database.all(`SELECT e.* FROM expectations e JOIN assignments a ON a.id=e.assignment
        WHERE e.owner=? AND e.state IN ('fulfilled','escalated') AND (e.state='escalated' OR e.awaited_phase=a.state)
        ORDER BY COALESCE(e.resolved_at,e.created_at) DESC,e.id DESC LIMIT 256`, owner) as Array<Record<string, unknown>>)
        .map(row => this.env.parse(ExpectationSchema, {
          id: row.id, owner: row.owner, assignment: row.assignment, awaitedPhase: row.awaited_phase,
          deadline: row.deadline, state: row.state, createdAt: row.created_at, resolvedAt: row.resolved_at,
        }));
    });
  }
}
