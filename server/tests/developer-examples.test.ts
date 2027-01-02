// D10-40-12 — Developer examples verification.
// Exercises the two bundled example plugins (plugins/welcome-bot, plugins/auto-role)
// and the Bot SDK example (bot-sdk/examples/welcomebot/index.js) against real
// manifest validation and runtime hook/route contracts.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { validateManifest, isAllowed } from '../plugins/allowlist';
import type { PluginContext } from '../../plugins/lifecycle';
import { setup as setupWelcomeBot } from '../../plugins/welcome-bot/index';
import { setup as setupAutoRole } from '../../plugins/auto-role/index';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

type HookHandler = (payload: unknown) => Promise<void> | void;
type RouteHandler = (req: unknown, res: { json: (body: unknown) => void }) => void;

function makePluginContext(
  meta: Record<string, unknown>,
  db: Record<string, unknown>,
): {
  ctx: PluginContext;
  hooks: Map<string, HookHandler[]>;
  emitted: Array<{ event: string; payload: unknown }>;
  routes: Map<string, RouteHandler>;
  logs: { log: jest.Mock; warn: jest.Mock; error: jest.Mock };
} {
  const hooks = new Map<string, HookHandler[]>();
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const routes = new Map<string, RouteHandler>();
  const logs = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };

  const ctx = {
    meta,
    db,
    logger: logs,
    hooks: {
      on(event: string, fn: HookHandler) {
        const list = hooks.get(event) ?? [];
        list.push(fn);
        hooks.set(event, list);
      },
      emit(event: string, payload: unknown) {
        emitted.push({ event, payload });
      },
    },
    registerRoute(method: string, routePath: string, handler: RouteHandler) {
      routes.set(`${method.toUpperCase()} ${routePath}`, handler);
    },
  } as unknown as PluginContext;

  return { ctx, hooks, emitted, routes, logs };
}

describe('developer examples (D10-40-12)', () => {
  describe('plugins/welcome-bot', () => {
    const manifestPath = path.join(REPO_ROOT, 'plugins', 'welcome-bot', 'plugin.json');

    test('manifest passes host allowlist and schema validation', () => {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      expect(validateManifest(manifest)).toEqual({ ok: true, reasons: [] });
      expect(isAllowed(manifest)).toBe(true);
    });

    test('sends welcome message to matching channel, falls back to first channel, and serves GET /config', async () => {
      const channels = [
        { _id: 'ch-first', name: 'duyurular' },
        { _id: 'ch-genel', name: 'Genel' },
      ];
      const find = jest.fn(async () => channels);
      const { ctx, hooks, emitted, routes } = makePluginContext(
        { id: 'welcome-bot', config: { messageTemplate: 'Merhaba {username} ({channelName})!', channelName: 'genel' } },
        { channels: { find } },
      );

      await setupWelcomeBot(ctx);
      const onJoin = hooks.get('member:joined')?.[0];
      expect(onJoin).toBeDefined();

      await onJoin!({ userId: 'u-1', serverId: 's-1', displayName: 'Ada', username: 'ada' });
      expect(find).toHaveBeenCalledWith({ serverId: 's-1', type: 'text' });
      expect(emitted).toEqual([
        {
          event: 'plugin:sendMessage',
          payload: {
            channelId: 'ch-genel',
            serverId: 's-1',
            content: 'Merhaba Ada (Genel)!',
            botName: 'Welcome Bot',
          },
        },
      ]);

      // Fallback to first text channel when configured channel name is absent
      find.mockResolvedValueOnce([{ _id: 'ch-only', name: 'lobby' }]);
      await onJoin!({ userId: 'u-2', serverId: 's-2', displayName: '', username: 'grace' });
      expect(emitted[1]?.payload).toMatchObject({
        channelId: 'ch-only',
        content: 'Merhaba grace (lobby)!',
      });

      // No channels -> no message emitted
      find.mockResolvedValueOnce([]);
      await onJoin!({ userId: 'u-3', serverId: 's-3', displayName: 'Linus', username: 'linus' });
      expect(emitted).toHaveLength(2);

      // GET /config route returns active status and config
      const res = { json: jest.fn() };
      routes.get('GET /config')?.({}, res);
      expect(res.json).toHaveBeenCalledWith({
        config: { messageTemplate: 'Merhaba {username} ({channelName})!', channelName: 'genel' },
        status: 'active',
      });
    });

    test('logs error cleanly when db lookup fails', async () => {
      const { ctx, hooks, emitted, logs } = makePluginContext(
        { id: 'welcome-bot', config: {} },
        { channels: { find: jest.fn(async () => { throw new Error('db down'); }) } },
      );
      await setupWelcomeBot(ctx);
      await hooks.get('member:joined')?.[0]?.({ userId: 'u-1', serverId: 's-1', displayName: 'Ada', username: 'ada' });
      expect(emitted).toHaveLength(0);
      expect(logs.error).toHaveBeenCalledWith('Mesaj gönderilemedi:', 'db down');
    });
  });

  describe('plugins/auto-role', () => {
    const manifestPath = path.join(REPO_ROOT, 'plugins', 'auto-role', 'plugin.json');

    test('manifest passes host allowlist and schema validation', () => {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
      expect(validateManifest(manifest)).toEqual({ ok: true, reasons: [] });
      expect(isAllowed(manifest)).toBe(true);
    });

    test('stays passive when roleId is unconfigured', async () => {
      const { ctx, hooks, logs } = makePluginContext({ id: 'auto-role', config: {} }, {});
      await setupAutoRole(ctx);
      expect(hooks.size).toBe(0);
      expect(logs.warn).toHaveBeenCalled();
    });

    test('grants configured role to new member, skips if already held, and serves GET /config', async () => {
      const findOne = jest.fn();
      const { ctx, hooks, emitted, routes } = makePluginContext(
        { id: 'auto-role', config: { roleId: 'role-member', delayMs: 0 } },
        { members: { findOne } },
      );

      await setupAutoRole(ctx);
      const onJoin = hooks.get('member:joined')?.[0];
      expect(onJoin).toBeDefined();

      // Member without role -> emits plugin:grantRole
      findOne.mockResolvedValueOnce({ userId: 'u-1', serverId: 's-1', roles: '["role-other"]' });
      await onJoin!({ userId: 'u-1', serverId: 's-1', username: 'ada' });
      expect(emitted).toEqual([
        { event: 'plugin:grantRole', payload: { userId: 'u-1', serverId: 's-1', roleId: 'role-member' } },
      ]);

      // Member already holding role -> no duplicate emit
      findOne.mockResolvedValueOnce({ userId: 'u-2', serverId: 's-1', roles: ['role-member'] });
      await onJoin!({ userId: 'u-2', serverId: 's-1', username: 'grace' });
      expect(emitted).toHaveLength(1);

      // Missing member -> no emit
      findOne.mockResolvedValueOnce(null);
      await onJoin!({ userId: 'u-3', serverId: 's-1', username: 'ghost' });
      expect(emitted).toHaveLength(1);

      // GET /config route
      const res = { json: jest.fn() };
      routes.get('GET /config')?.({}, res);
      expect(res.json).toHaveBeenCalledWith({ roleId: 'role-member', delayMs: 0, status: 'active' });
    });
  });

  describe('bot-sdk/examples/welcomebot', () => {
    const examplePath = path.join(REPO_ROOT, 'bot-sdk', 'examples', 'welcomebot', 'index.js');

    test('registers ready handler, ping and welcome commands, and calls connect()', async () => {
      const source = fs.readFileSync(examplePath, 'utf8');
      const listeners = new Map<string, (info: unknown) => void>();
      const commands = new Map<string, { description: string; handler: (ctx: { user?: { username?: string }; reply: (msg: string) => Promise<void> }) => Promise<void> }>();
      let connectCalled = false;
      let capturedOptions: Record<string, unknown> | null = null;

      class FakeBridgeBot {
        constructor(opts: Record<string, unknown>) { capturedOptions = opts; }
        on(event: string, fn: (info: unknown) => void) { listeners.set(event, fn); }
        command(name: string, def: { description: string; handler: (ctx: { user?: { username?: string }; reply: (msg: string) => Promise<void> }) => Promise<void> }) {
          commands.set(name, def);
        }
        async connect() { connectCalled = true; }
      }

      const sandbox = {
        require: (id: string) => {
          if (id === 'bridge-bot-sdk') return { BridgeBot: FakeBridgeBot };
          throw new Error(`Unexpected require: ${id}`);
        },
        process: {
          env: { BRIDGE_BOT_TOKEN: 'brg_test_token', BRIDGE_SERVER_URL: 'http://127.0.0.1:3001' },
          exit: jest.fn(),
        },
        console: { log: jest.fn(), error: jest.fn() },
      };

      vm.runInNewContext(source, sandbox, { filename: examplePath });

      expect(capturedOptions).toEqual({
        token: 'brg_test_token',
        serverUrl: 'http://127.0.0.1:3001',
        debug: true,
      });
      expect(connectCalled).toBe(true);
      expect(listeners.has('ready')).toBe(true);
      listeners.get('ready')!({ username: 'WelcomeBot' });
      expect(sandbox.console.log).toHaveBeenCalledWith('✅ WelcomeBot hazır');

      const pingReply = jest.fn(async () => undefined);
      await commands.get('ping')!.handler({ reply: pingReply });
      expect(pingReply).toHaveBeenCalledWith('🏓 Pong!');

      const welcomeReply = jest.fn(async () => undefined);
      await commands.get('welcome')!.handler({ user: { username: 'ada' }, reply: welcomeReply });
      expect(welcomeReply).toHaveBeenCalledWith('Hoş geldin, ada! 🌉');
    });
  });
});
