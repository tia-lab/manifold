import type { AttentionHost, AttentionStatus } from './types/sessions.ts';

// Durable mail is the queue. Busy sessions defer until agent_settled, allowing
// cancellation to suppress the notice before Pi starts another turn.
export class Attention {
  private host: AttentionHost;
  private pending = 0;
  private announced = 0;
  private paused = false;
  private stopped = false;
  constructor(host: AttentionHost) { this.host = host; }
  get state(): AttentionStatus {
    return { paused: this.paused, pendingRevision: this.pending, announcedRevision: this.announced, stopped: this.stopped };
  }
  observe(revision: number): void {
    if (this.stopped) return;
    this.pending = revision; this.flush();
  }
  flush(): void {
    if (this.stopped) return;
    if (!this.paused && this.pending > this.announced && this.host.isIdle()) {
      const previous = this.announced;
      this.announced = this.pending;
      try { this.host.notice(this.pending); }
      catch { this.announced = previous; this.paused = true; }
    }
    this.host.status(this.state);
  }
  pause(): void { this.paused = true; this.flush(); }
  resume(): void {
    if (this.stopped) return;
    this.paused = false; this.announced = 0; this.flush();
  }
  stop(): void { this.stopped = true; }
}
