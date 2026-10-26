import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import manifold from '../src/extension.ts';
import { fixture } from './helpers.ts';

function instance() {
  const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => unknown }>();
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const registrations: string[] = [];
  const api = {
    registerFlag: () => {},
    getFlag: () => undefined,
    registerTool: () => {},
    registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => unknown }) => {
      registrations.push(name);
      commands.set(name, command);
    },
    on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
      handlers.set(name, handler);
      return () => {};
    },
    sendMessage: () => {},
    sendUserMessage: () => {},
  };
  manifold(api as unknown as ExtensionAPI);
  return {
    registrations,
    command: async (name: string, args: string, ctx: ExtensionContext): Promise<unknown> => {
      const command = commands.get(name);
      assert.ok(command, 'registered command ' + name);
      return command.handler(args, ctx);
    },
    dispatch: async (name: string, event: unknown, ctx: ExtensionContext): Promise<void> => {
      const handler = handlers.get(name);
      assert.ok(handler, 'registered handler ' + name);
      await handler(event, ctx);
    },
  };
}

function context(root: string, trusted = true, session = 'binding-test'): ExtensionContext {
  const fake = {
    cwd: root, mode: 'rpc', isIdle: () => true, isProjectTrusted: () => trusted,
    sessionManager: { getSessionId: () => session },
    ui: { setStatus: () => {}, theme: { fg: (_color: string, text: string) => text },
      notify: () => {}, onTerminalInput: () => () => {} },
  };
  // SAFETY: the extension reads only cwd/mode/isIdle/isProjectTrusted/sessionManager/ui.
  return fake as unknown as ExtensionContext;
}

function refusal(expected: RegExp) {
  return (error: unknown): true => {
    const safe = error as { code?: string; message?: string };
    assert.equal(safe.code, 'INVALID_REQUEST');
    assert.match(String(safe.message), expected);
    return true;
  };
}

function ordinaryValidation(error: unknown): true {
  const safe = error as { code?: string; message?: string };
  assert.equal(safe.code, 'INVALID_REQUEST');
  assert.match(String(safe.message), /Invalid profile name/);
  assert.doesNotMatch(String(safe.message), /unbound session/);
  return true;
}

test('manual activation rejects migrate before profile writes; shutdown clears the callback', async t => {
  const f = fixture(t);
  f.manifest.connection.serversEnv = 'MANIFOLD_BINDING_TEST_NATS';
  f.save();
  const app = instance();
  assert.equal(app.registrations.filter(name => name === 'manifold-profile').length, 1);
  const ctx = context(f.root);
  const pointer = join(f.root, '.pi/manifold/project.json');
  const fork = join(f.root, '.pi/manifold/fork');
  const journal = join(f.root, '.pi/manifold/journal.json');
  let stopped = false;
  try {
    await app.command('manifold-activate', JSON.stringify({ agentId: 'human', root: f.root }), ctx);
    await assert.rejects(app.command('manifold-profile', 'migrate local', ctx), refusal(/unbound session/));
    assert.equal(existsSync(pointer), false, 'no pointer write on bound refusal');
    assert.equal(existsSync(fork), false, 'no clone write on bound refusal');
    assert.equal(existsSync(journal), false, 'no journal write on bound refusal');

    await app.dispatch('session_shutdown', undefined, ctx);
    stopped = true;
    await assert.rejects(app.command('manifold-profile', 'migrate bad/name', ctx), ordinaryValidation);
  } finally {
    if (!stopped) await app.dispatch('session_shutdown', undefined, ctx);
  }
});

test('failed activation does not leave a live-binding callback', async t => {
  const f = fixture(t);
  f.manifest.connection.serversEnv = 'MANIFOLD_BINDING_TEST_NATS';
  f.save();
  const app = instance();
  const untrusted = context(f.root, false);
  await assert.rejects(app.command('manifold-activate', JSON.stringify({ agentId: 'human', root: f.root }), untrusted),
    { code: 'DENIED' });
  await assert.rejects(app.command('manifold-profile', 'migrate bad/name', context(f.root)), ordinaryValidation);
  await app.dispatch('session_shutdown', undefined, context(f.root));
});
