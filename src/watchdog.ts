import { requireThat } from './errors.ts';
import type { Expectation } from './types/org.ts';

export interface WatchdogSource {
  watch(now: number): Expectation[];
}
export interface WatchdogOptions {
  clock?: () => number;
  intervalMs?: number;
}
const key = (expectation: Expectation) => expectation.id + ':' + expectation.state;

// Sibling of the notification pump. It reads/escalates SQLite expectations only and
// emits one coalesced, metadata-only attention notice per tick with fresh events.
export class WatchdogPump {
  private readonly source: WatchdogSource;
  private readonly notify: (events: Expectation[]) => void;
  private readonly clock: () => number;
  private readonly intervalMs: number;
  private readonly announced = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private paused = false;
  constructor(source: WatchdogSource, notify: (events: Expectation[]) => void, options: WatchdogOptions = {}) {
    this.source = source; this.notify = notify;
    this.clock = options.clock ?? Date.now;
    this.intervalMs = options.intervalMs ?? 1000;
  }
  start(): void {
    requireThat(!this.timer && !this.stopped, 'CONFLICT', 'Watchdog cannot be started twice or after shutdown.');
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.timer.unref();
    this.tick();
  }
  tick(now = this.clock()): void {
    if (this.stopped) return;
    let events: Expectation[];
    try { events = this.source.watch(now); }
    catch { return; }
    const current = new Set(events.map(key));
    for (const previous of this.announced) if (!current.has(previous)) this.announced.delete(previous);
    if (this.paused) return;
    const fresh = events.filter(expectation => !this.announced.has(key(expectation)));
    if (!fresh.length) return;
    for (const expectation of fresh) this.announced.add(key(expectation));
    try { this.notify(fresh); }
    catch {
      for (const expectation of fresh) this.announced.delete(key(expectation));
      this.paused = true;
    }
  }
  pause(): void { this.paused = true; }
  resume(): void {
    if (this.stopped) return;
    this.paused = false;
    this.tick();
  }
  stop(): void {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
  }
}
