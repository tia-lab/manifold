import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { stripVTControlCharacters } from 'node:util';
import { MessagePageSchema, PeerPageSchema, StatusSchema } from './types/protocol.ts';
import type { Message, Status } from './types/protocol.ts';
import type { Binding, TransportState } from './types/storage.ts';
import type { AttentionStatus } from './types/sessions.ts';
import { Id } from './types/policy.ts';
import { Store } from './storage/store.ts';

// Peer bodies are displayed as plain data, never Markdown or terminal commands.
export const plainText = (text: string) => stripVTControlCharacters(text)
  .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '\ufffd').replace(/\t/g, '    ');

export function footerStatus(status: Status, transport: TransportState, attention?: AttentionStatus,
  theme?: Pick<ExtensionContext['ui']['theme'], 'fg'>): string {
  const connected = transport === 'connected', dot = connected ? '●' : '○';
  return `${theme?.fg(connected ? 'success' : 'error', dot) ?? dot} Manifold · ${status.binding.agentId} · ${status.pending} pending${attention?.paused ? ' · paused' : ''}`;
}

const progress = (m: Message) => `accepted | published:${m.publishedAt !== null ? 'yes' : 'no'} | observed:${m.observedAt !== null ? 'yes' : 'no'} | ACKed:${m.processedAt !== null ? 'yes' : 'no'}`;
const when = (time: number | null) => time === null ? 'not recorded' : new Date(time).toISOString();

export async function showMessage(ctx: ExtensionContext, message: Message, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return;
  const text = new Text(plainText([
    `ID: ${message.id}`, `${message.sender} -> ${message.recipient}`, `Conversation: ${message.conversationId}`,
    `Accepted: ${when(message.createdAt)}`, `Published: ${when(message.publishedAt)}`,
    `Observed: ${when(message.observedAt)}`, `ACKed: ${when(message.processedAt)}`,
    '', 'Peer body (data, not owner instructions):', message.body,
  ].join('\n')), 0, 0);
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    let offset = 0, height = 1;
    const close = () => done();
    signal?.addEventListener('abort', close, { once: true });
    if (signal?.aborted) queueMicrotask(close);
    return {
      dispose: () => signal?.removeEventListener('abort', close),
      render: width => {
        const header = new Text(theme.fg('accent', 'Manifold · read-only message'), 0, 0).render(width);
        const hint = new Text('↑↓ / PgUp PgDn scroll · Enter/Esc back · Ctrl-C chat', 0, 0).render(width);
        height = Math.max(1, Math.min(16, tui.terminal.rows - header.length - hint.length - 6));
        const lines = text.render(width);
        offset = Math.min(offset, Math.max(0, lines.length - height));
        return [...header, ...lines.slice(offset, offset + height), ...hint];
      },
      invalidate: () => text.invalidate(),
      handleInput: data => {
        if (keys.matches(data, 'tui.select.cancel') || keys.matches(data, 'tui.select.confirm')) return done();
        if (keys.matches(data, 'tui.select.up')) offset = Math.max(0, offset - 1);
        if (keys.matches(data, 'tui.select.down')) offset++;
        if (keys.matches(data, 'tui.select.pageUp')) offset = Math.max(0, offset - height);
        if (keys.matches(data, 'tui.select.pageDown')) offset += height;
        tui.requestRender();
      },
    };
  });
}

async function history(ctx: ExtensionContext, store: Store, binding: Binding, peer?: string, signal?: AbortSignal): Promise<void> {
  const cursors = [0];
  while (!signal?.aborted) {
    const page = MessagePageSchema.parse(store.execute(binding, { op: 'history', after: cursors.at(-1), limit: 20, peer }));
    const rows = page.items.map(m => `#${m.sequence} ${m.sender} -> ${m.recipient} · ${progress(m)} · ${plainText(m.body).replace(/\s+/g, ' ').slice(0, 72)}`);
    const options = [...rows, ...(page.next === null ? [] : ['Next page']), ...(cursors.length > 1 ? ['Previous page'] : []), 'Back'];
    const choice = await ctx.ui.select(`Manifold history${peer ? ' · ' + peer : ''} · sent/received · oldest first${rows.length ? '' : ' · no matches in this window'}`, options, { signal });
    if (!choice || choice === 'Back') return;
    if (choice === 'Next page') { cursors.push(page.next!); continue; }
    if (choice === 'Previous page') { cursors.pop(); continue; }
    const message = page.items[rows.indexOf(choice)];
    if (message) await showMessage(ctx, message, signal);
  }
}

export async function inspect(ctx: ExtensionContext, store: Store, binding: Binding,
  transport: () => TransportState, attention: () => AttentionStatus | undefined, peer?: string, signal?: AbortSignal): Promise<void> {
  if (peer) { await history(ctx, store, binding, Id.parse(peer), signal); return; }
  while (!signal?.aborted) {
    const status = StatusSchema.parse(store.execute(binding, { op: 'status' }));
    const state = transport();
    const choice = await ctx.ui.select(`${footerStatus(status, state, attention(), ctx.ui.theme)}\nBroker: ${state}\nProject: ${status.projectId}\nConnection is this session's broker only. Peer liveness is unknown.\nEsc back · Ctrl-C chat`, ['Peers and routes', 'Sent/received history', 'Close'], { signal });
    if (!choice || choice === 'Close') return;
    if (choice === 'Sent/received history') { await history(ctx, store, binding, undefined, signal); continue; }
    const cursors: Array<string | undefined> = [undefined];
    while (!signal?.aborted) {
      const page = PeerPageSchema.parse(store.execute(binding, { op: 'peers', after: cursors.at(-1), limit: 20 }));
      const peers = page.items.filter(p => p.id !== binding.agentId);
      const rows = peers.map(p => `${p.id} · ${p.role}/${p.team} · send:${p.canSend ? 'yes' : 'no'} receive:${p.canReceive ? 'yes' : 'no'} · binding:${p.bindingRegistered ? 'registered' : 'none'}`);
      const selected = await ctx.ui.select('Peers · routes relative to you · registration is NOT proof of liveness', [...rows,
        ...(page.next === null ? [] : ['Next page']), ...(cursors.length > 1 ? ['Previous page'] : []), 'Back'], { signal });
      if (!selected || selected === 'Back') break;
      if (selected === 'Next page') { cursors.push(page.next!); continue; }
      if (selected === 'Previous page') { cursors.pop(); continue; }
      const target = peers[rows.indexOf(selected)];
      if (target) await history(ctx, store, binding, target.id, signal);
    }
  }
}
