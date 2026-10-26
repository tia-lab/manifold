import type { AttentionHost, AttentionStatus } from './types/sessions.ts';

export interface AttentionOptions {
  clock?: () => number;
  after?: (delayMs: number, run: () => void) => () => void;
  retryBaseMs?: number;
  retryMaxMs?: number;
}

const defaultAfter = (delayMs: number, run: () => void) => {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
};
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 240);

// Durable mail is the queue. Busy sessions defer until agent_settled. Cancellation
// is not an attention decision: it must not advance past an undelivered revision.
export class Attention {
  private readonly host: AttentionHost;
  private readonly clock: () => number;
  private readonly after: (delayMs: number, run: () => void) => () => void;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private pending = 0;
  private announced = 0;
  private pausedByOperator = false;
  private retryAttempt = 0;
  private nextRetryAt: number | null = null;
  private lastError: string | null = null;
  private cancelPendingRetry?: () => void;
  private stopped = false;
  constructor(host: AttentionHost, options: AttentionOptions = {}) {
    this.host = host;
    this.clock = options.clock ?? Date.now;
    this.after = options.after ?? defaultAfter;
    this.retryBaseMs = options.retryBaseMs ?? 1000;
    this.retryMaxMs = options.retryMaxMs ?? 30000;
  }
  get state(): AttentionStatus {
    return {
      paused: this.pausedByOperator || this.retryAttempt > 0,
      pendingRevision: this.pending, announcedRevision: this.announced, stopped: this.stopped,
      pausedReason: this.pausedByOperator ? 'operator' : this.retryAttempt > 0 ? 'notice-failure' : null,
      retryAttempt: this.retryAttempt, nextRetryAt: this.nextRetryAt, lastError: this.lastError,
    };
  }
  observe(revision: number): void {
    if (this.stopped) return;
    this.pending = revision; this.flush();
  }
  flush(): void {
    if (this.stopped) return;
    if (this.pausedByOperator) {
      this.cancelRetry(); this.host.status(this.state); return;
    }
    if (this.pending <= this.announced) {
      this.clearFailure(); this.host.status(this.state); return;
    }
    if (!this.host.isIdle()) { this.host.status(this.state); return; }
    const now = this.clock();
    if (this.nextRetryAt !== null && now < this.nextRetryAt) {
      this.scheduleRetry(); this.host.status(this.state); return;
    }
    const previous = this.announced;
    this.announced = this.pending;
    try { this.host.notice(this.pending); this.clearFailure(); }
    catch (error) { this.announced = previous; this.fail(error, now); }
    this.host.status(this.state);
  }
  pause(): void {
    this.pausedByOperator = true; this.cancelRetry(); this.flush();
  }
  resume(): void {
    if (this.stopped) return;
    this.pausedByOperator = false; this.announced = 0; this.clearFailure(); this.flush();
  }
  // Cancellation is not an attention decision: it never advances `announced`, so an
  // undelivered revision still announces at settle and a failed-notice retry survives.
  cancelTurn(): void {
    if (this.stopped) return;
    this.host.status(this.state);
  }
  stop(): void { this.stopped = true; this.cancelRetry(); }
  private fail(error: unknown, now: number): void {
    this.retryAttempt += 1;
    this.lastError = describe(error);
    this.nextRetryAt = now + Math.min(this.retryMaxMs,
      this.retryBaseMs * 2 ** Math.min(this.retryAttempt - 1, 5));
    this.scheduleRetry();
  }
  private clearFailure(): void {
    this.retryAttempt = 0; this.nextRetryAt = null; this.lastError = null; this.cancelRetry();
  }
  private scheduleRetry(): void {
    this.cancelRetry();
    if (this.nextRetryAt === null) return;
    const delay = Math.max(0, this.nextRetryAt - this.clock());
    this.cancelPendingRetry = this.after(delay, () => {
      this.cancelPendingRetry = undefined; this.flush();
    });
  }
  private cancelRetry(): void {
    if (this.cancelPendingRetry) { this.cancelPendingRetry(); this.cancelPendingRetry = undefined; }
  }
}
