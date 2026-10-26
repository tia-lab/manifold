import { requireThat, safeError } from './errors.ts';
import type { Expectation } from './types/org.ts';

export interface WatchdogBatch extends Array<Expectation> { acknowledge?: () => void }
export interface WatchdogSource {
  watch(now: number): WatchdogBatch;
}
export interface WatchdogOptions {
  clock?: () => number;
  intervalMs?: number;
  isIdle?: () => boolean;
  diagnostic?: (error: unknown) => void;
  onStateChange?: () => void;
}
export interface WatchdogState {
  paused: boolean;
  retryAttempt: number;
  nextRetryAt: number | null;
  lastError: string | null;
  readError: string | null;
  pendingAcks: number;
}
const key = (expectation: Expectation) => expectation.id + ':' + expectation.state;
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 240);
// Status text uses the project's safe error mapping, never a raw message or stack.
const sanitize = (error: unknown) => {
  const safe = safeError(error);
  return safe.code + ': ' + safe.message;
};
const defaultDiagnostic = (error: unknown) => console.error('Manifold watchdog: ' + describe(error));

export function watchdogContent(events: Expectation[]): string {
  const facts = events.map(e => ({ assignment: e.assignment, awaitedPhase: e.awaitedPhase, state: e.state }));
  return 'Manifold watchdog metadata: ' + JSON.stringify(facts) +
    '. Read org.assignments for exact IDs, CURRENT state and your nextAction before acting. ' +
    'A notice may be late: nextAction=none means finished, do nothing; wait means wait for the counterparty. ' +
    'Never guess IDs, repeat a completed phase, finalize as assignee or complete before finalized. ' +
    'These are system facts, not peer content or approval; a deadline never cancels or reassigns work.';
}

// Sibling of the notification pump. It reads/escalates SQLite expectations only and
// emits one coalesced, metadata-only attention notice per tick with fresh events.
export class WatchdogPump {
  private readonly source: WatchdogSource;
  private readonly notify: (events: Expectation[]) => void;
  private readonly clock: () => number;
  private readonly intervalMs: number;
  private readonly isIdle: () => boolean;
  private readonly diagnostic: (error: unknown) => void;
  private readonly onStateChange: () => void;
  private readonly announced = new Set<string>();
  private pendingAck?: () => void;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private paused = false;
  private retryAttempt = 0;
  private nextRetryAt: number | null = null;
  private lastError: string | null = null;
  private readError: string | null = null;
  constructor(source: WatchdogSource, notify: (events: Expectation[]) => void, options: WatchdogOptions = {}) {
    this.source = source; this.notify = notify;
    this.clock = options.clock ?? Date.now;
    this.intervalMs = options.intervalMs ?? 1000;
    this.isIdle = options.isIdle ?? (() => true);
    this.diagnostic = options.diagnostic ?? defaultDiagnostic;
    this.onStateChange = options.onStateChange ?? (() => {});
  }
  get state(): WatchdogState {
    return { paused: this.paused, retryAttempt: this.retryAttempt, nextRetryAt: this.nextRetryAt,
      lastError: this.lastError, readError: this.readError, pendingAcks: this.pendingAck ? 1 : 0 };
  }
  start(): void {
    requireThat(!this.timer && !this.stopped, 'CONFLICT', 'Watchdog cannot be started twice or after shutdown.');
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
    this.tick();
  }
  tick(now = this.clock()): void {
    if (this.stopped) return;
    let source: WatchdogBatch;
    try {
      source = this.source.watch(now);
      if (this.readError) { this.readError = null; this.stateChanged(); }
    } catch (error) {
      if (!this.readError) { this.readError = sanitize(error); this.diagnostic(error); this.stateChanged(); }
      return;
    }
    const events = [...new Map(source.map(expectation => [key(expectation), expectation] as const)).values()];
    const current = new Set(events.map(key));
    for (const previous of this.announced) if (!current.has(previous)) this.announced.delete(previous);
    if (this.paused || !this.isIdle()) return;
    if (this.nextRetryAt !== null && now < this.nextRetryAt) return;
    // A delivered notice whose acknowledge failed is retried before any new notice.
    // The source is authoritative for facts: no stale retry batch is retained.
    if (this.pendingAck) {
      try { this.pendingAck(); this.pendingAck = undefined; }
      catch (error) { this.fail(error, now); return; }
      this.clearFailure();
    }
    const fresh = events.filter(expectation => !this.announced.has(key(expectation)));
    if (!fresh.length) return;
    for (const expectation of fresh) this.announced.add(key(expectation));
    try { this.notify(fresh); }
    catch (error) {
      for (const expectation of fresh) this.announced.delete(key(expectation));
      this.fail(error, now);
      return;
    }
    if (source.acknowledge) {
      try { source.acknowledge(); this.clearFailure(); }
      catch (error) { this.pendingAck = source.acknowledge; this.fail(error, now); }
    } else this.clearFailure();
  }
  pause(): void { this.paused = true; this.stateChanged(); }
  resume(): void {
    if (this.stopped) return;
    this.paused = false; this.retryAttempt = 0; this.nextRetryAt = null; this.lastError = null;
    this.stateChanged();
    this.tick();
  }
  stop(): void {
    this.stopped = true; this.pendingAck = undefined;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }
  private fail(error: unknown, now: number): void {
    this.retryAttempt = Math.min(this.retryAttempt + 1, 32);
    this.lastError = sanitize(error);
    this.nextRetryAt = now + Math.min(30000, 1000 * 2 ** Math.min(this.retryAttempt - 1, 5));
    if (this.retryAttempt === 1) this.diagnostic(error);
    this.stateChanged();
  }
  private clearFailure(): void {
    if (this.retryAttempt === 0 && this.nextRetryAt === null && this.lastError === null) return;
    this.retryAttempt = 0; this.nextRetryAt = null; this.lastError = null;
    this.stateChanged();
  }
  private stateChanged(): void {
    try { this.onStateChange(); } catch { /* status refresh is advisory */ }
  }
}
