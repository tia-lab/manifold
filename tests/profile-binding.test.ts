import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import manifold from '../src/extension.ts';
import { fixture, stubTransport } from './helpers.ts';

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
  manifold(api as unknown as ExtensionAPI, { connect: stubTransport });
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

function inlineCatalog(error: unknown): true {
  const safe = error as { code?: string; message?: string };
  assert.equal(safe.code, 'INVALID_REQUEST');
  assert.match(String(safe.message), /Inline project\.json has no profile catalog/);
  return true;
}

test('manual activation rejects an inline catalog mutation before profile writes; shutdown clears the callback', async t => {
  const f = fixture(t);
  f.manifest.connection.serversEnv = 'MANIFOLD_BINDING_TEST_NATS';
  f.save();
  const app = instance();
  assert.deepEqual(app.registrations, ['manifold'], 'exactly one human-facing command');
  const ctx = context(f.root);
  const pointer = join(f.root, '.pi/manifold/project.json');
  const clones = join(f.root, '.pi/manifold/profiles');
  const journal = join(f.root, '.pi/manifold/journal.json');
  let stopped = false;
  try {
    await app.command('manifold', 'activate ' + JSON.stringify({ agentId: 'human', root: f.root }), ctx);
    const before = readFileSync(pointer);
    await assert.rejects(app.command('manifold', 'profile add local git:file:///tmp/x v1', ctx), inlineCatalog);
    assert.deepEqual(readFileSync(pointer), before, 'no pointer write on inline refusal');
    assert.equal(existsSync(clones), false, 'no clone write on inline refusal');
    assert.equal(existsSync(journal), false, 'no journal write on inline refusal');

    await app.dispatch('session_shutdown', undefined, ctx);
    stopped = true;
    await assert.rejects(app.command('manifold', 'profile add bad/name git:file:///tmp/x v1', ctx), inlineCatalog);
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
  await assert.rejects(app.command('manifold', 'activate ' + JSON.stringify({ agentId: 'human', root: f.root }), untrusted),
    { code: 'DENIED' });
  await assert.rejects(app.command('manifold', 'profile add bad/name git:file:///tmp/x v1', context(f.root)), inlineCatalog);
  await app.dispatch('session_shutdown', undefined, context(f.root));
});
