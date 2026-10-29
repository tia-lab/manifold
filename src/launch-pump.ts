import { requireThat, safeError } from './errors.ts';

export interface LaunchSource { observe(now: number): number }
export interface LaunchPumpOptions {
  intervalMs?: number;
  clock?: () => number;
  diagnostic?: (error: unknown) => void;
  onStateChange?: (changed: number) => void;
}
const describe = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 240);
const defaultDiagnostic = (error: unknown) => console.error('Manifold launch pump: ' + describe(error));

// Observes detached Herdr launches without blocking the caller or the agent turn.
// State is already durable before the spawn; a failed read is retried next tick.
export class LaunchPump {
  private readonly source: LaunchSource;
  private readonly intervalMs: number;
  private readonly clock: () => number;
  private readonly diagnostic: (error: unknown) => void;
  private readonly onStateChange: (changed: number) => void;
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private busy = false;
  private lastError: string | null = null;
  private lastDiagnostic: string | null = null;

  constructor(source: LaunchSource, options: LaunchPumpOptions = {}) {
    this.source = source;
    this.intervalMs = options.intervalMs ?? 1000;
    this.clock = options.clock ?? Date.now;
    this.diagnostic = options.diagnostic ?? defaultDiagnostic;
    this.onStateChange = options.onStateChange ?? (() => {});
  }
  get state(): { lastError: string | null } { return { lastError: this.lastError }; }
  start(): void {
    requireThat(!this.timer && !this.stopped, 'CONFLICT', 'Launch pump cannot be started twice or after shutdown.');
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
    this.tick();
  }
  tick(now = this.clock()): void {
    if (this.stopped || this.busy) return;
    this.busy = true;
    try {
      const changed = this.source.observe(now);
      this.lastError = null;
      this.lastDiagnostic = null;
      if (changed > 0) this.onStateChange(changed);
    } catch (error) {
      const safe = safeError(error);
      const message = safe.code + ': ' + safe.message;
      this.lastError = message;
      if (message !== this.lastDiagnostic) { this.lastDiagnostic = message; this.diagnostic(error); }
    } finally { this.busy = false; }
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }
}
