import { readFileSync } from 'node:fs';
import { connect, credsAuthenticator } from '@nats-io/transport-node';
import type { NatsConnection, NodeConnectionOptions } from '@nats-io/transport-node';
import type { Binding, TransportState } from './types/storage.ts';
import type { ConnectionProfile } from './types/policy.ts';
import { Store } from './storage/store.ts';
import { ManifoldError, requireThat } from './errors.ts';

export function connectionOptions(profile: ConnectionProfile, serverOverride?: string): NodeConnectionOptions {
  const value = serverOverride ?? process.env[profile.serversEnv];
  requireThat(value && value.length <= 32768, 'TRANSPORT_DEGRADED',
    'Host server reference ' + profile.serversEnv + ' is missing/invalid.');
  const servers = value.split(',').map(s => s.trim());
  requireThat(servers.length <= 8 && servers.every(s => {
    try {
      const u = new URL(s.includes('://') ? s : 'nats://' + s);
      return ['nats:', 'tls:'].includes(u.protocol) && u.hostname && !u.username && !u.password &&
        !u.search && !u.hash && (!u.pathname || u.pathname === '/');
    } catch { return false; }
  }), 'TRANSPORT_DEGRADED', 'Use non-secret NATS endpoints without userinfo, query or fragment.');
  const options: NodeConnectionOptions = { servers, timeout: 2000, reconnect: true, maxReconnectAttempts: -1 };
  if (profile.auth.mode === 'token') {
    const token = process.env[profile.auth.tokenEnv];
    requireThat(token, 'TRANSPORT_DEGRADED', 'Host token reference is unavailable.');
    options.token = token;
  } else if (profile.auth.mode === 'creds') {
    const file = process.env[profile.auth.fileEnv];
    requireThat(file, 'TRANSPORT_DEGRADED', 'Host credential-file reference is unavailable.');
    options.authenticator = credsAuthenticator(() => readFileSync(file));
  }
  return options;
}

// Connect before any binding is written, so a missing or unreachable broker cannot leave
// an attempt behind. Subscription waits for the binding (the inbox topic names the agent).
export async function openTransport(profile: ConnectionProfile, serverOverride: string | undefined,
  timeoutMs = 2000): Promise<NatsConnection> {
  const options = connectionOptions(profile, serverOverride);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      connect(options),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ManifoldError('TRANSPORT_DEGRADED',
          'NATS broker unreachable at the configured endpoints within ' + timeoutMs + ' ms.')), timeoutMs);
      }),
    ]);
  } catch (error) {
    // A refused connection is the same operator problem as a timeout; never surface a raw
    // driver error from activation, and never echo endpoint credentials into the message.
    if (error instanceof ManifoldError) throw error;
    throw new ManifoldError('TRANSPORT_DEGRADED',
      'NATS broker unreachable at the configured endpoints: ' + String((error as Error)?.message ?? error));
  } finally { if (timer) clearTimeout(timer); }
}

export class NotificationPump {
  state: TransportState = 'pending';
  private connection?: NatsConnection;
  private timer?: ReturnType<typeof setInterval>;
  private flight?: Promise<void>;
  private stopping = false;
  private hintQueued = false;
  private failures = 0;
  private nextConnect = 0;
  readonly store: Store;
  readonly binding: Binding;
  private onInbox: (revision: number) => void;
  private servers?: string;
  private onStatus: () => void;
  private subscribed = false;
  constructor(store: Store, binding: Binding, onInbox: (revision: number) => void = () => {}, servers?: string,
    onStatus: () => void = () => {}, existing?: NatsConnection) {
    this.store = store; this.binding = binding; this.onInbox = onInbox; this.servers = servers;
    this.onStatus = onStatus;
    if (existing && !existing.isClosed()) this.connection = existing;
  }
  // Idempotent: connects if needed, then subscribes once. A subscribe failure must not leave
  // a connection that later looks healthy while the inbox is dead.
  private async ensureConnection(): Promise<void> {
    if (!this.connection || this.connection.isClosed()) {
      const options = connectionOptions(this.store.policy.connection, this.servers);
      options.reconnectDelayHandler = () => Math.min(30000, 1000 * 2 ** Math.min(this.failures++, 5) + Math.random() * 250);
      const connection = await connect(options);
      if (this.stopping) { await connection.close(); throw new ManifoldError('TRANSPORT_DEGRADED', 'Pump stopped during connect.'); }
      this.connection = connection;
    }
    if (this.subscribed) return;
    const connection = this.connection;
    try {
      connection.subscribe(`manifold.v1.${this.store.policy.projectId}.${this.binding.agentId}.inbox`, {
        callback: () => {
          // Payloads are untrusted hints only. Coalesce at most one early pump per second.
          if (!this.hintQueued) { this.hintQueued = true; this.tick(); }
        },
      });
      this.subscribed = true; this.failures = 0;
    } catch (error) {
      this.subscribed = false; this.connection = undefined;
      await connection.close();
      throw new ManifoldError('TRANSPORT_DEGRADED',
        'Inbox subscription failed: ' + String((error as Error)?.message ?? error));
    }
  }
  // Activation awaits this: at least one successful connect (and subscription) before the
  // project is considered active. A later drop may still degrade a running project.
  async connectOnce(timeoutMs = 2000): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([this.ensureConnection(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ManifoldError('TRANSPORT_DEGRADED',
          'Initial connect timed out after ' + timeoutMs + ' ms.')), timeoutMs);
      })]);
      this.state = 'connected'; this.reportStatus();
    } finally { if (timer) clearTimeout(timer); }
  }
  start(): void {
    requireThat(!this.timer && !this.stopping, 'CONFLICT', 'Pump cannot be started twice or after shutdown.');
    this.timer = setInterval(() => { this.hintQueued = false; this.tick(); }, 1000);
    this.timer.unref(); this.tick();
  }
  private tick(): void {
    if (this.flight || this.stopping) return;
    this.flight = this.run().catch(() => { this.state = 'degraded'; })
      .finally(() => { this.flight = undefined; this.reportStatus(); });
  }
  private reportStatus(): void {
    try { this.onStatus(); } catch { /* Presentation failure must not change delivery or transport state. */ }
  }
  private async run(): Promise<void> {
    this.onInbox(this.store.observe(this.binding));
    if (!this.connection || this.connection.isClosed() || !this.subscribed) {
      if (Date.now() < this.nextConnect) return;
      try {
        await this.ensureConnection();
      } catch {
        this.state = 'degraded';
        this.nextConnect = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(this.failures++, 5) + Math.random() * 250);
        return;
      }
    }
    if (this.stopping) return;
    const connection = this.connection;
    if (!connection) return;
    const pending = this.store.outbox(this.binding);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      for (const message of pending) connection.publish(
        `manifold.v1.${this.store.policy.projectId}.${message.recipient}.inbox`,
        new TextEncoder().encode(JSON.stringify({ messageId: message.id, sequence: message.sequence })));
      // Flush also probes an otherwise idle/reconnecting connection; never infer processing.
      await Promise.race([connection.flush(), new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new ManifoldError('TRANSPORT_DEGRADED', 'Publication flush timed out.')), 2000);
      })]);
      if (!this.stopping) {
        if (pending.length) this.store.published(this.binding, pending.map(m => m.id));
        this.state = 'connected';
      }
    } catch {
      this.state = 'degraded'; await connection.close(); this.connection = undefined;
    } finally { if (timeout) clearTimeout(timeout); }
  }
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    await this.connection?.close();
    this.connection = undefined; this.subscribed = false;
    await this.flight;
    this.state = 'stopped';
    this.reportStatus();
  }
}
