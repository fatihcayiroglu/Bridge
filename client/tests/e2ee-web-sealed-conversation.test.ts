// The encrypted conversation on screen (client/js/core/e2ee/SealedConversation.svelte), over the real runtime and
// courier and a world with the server's and the module's rules (tests/helpers/e2ee-world.ts).
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { setLocale } from '../js/core/i18n/index.ts';
import SealedConversation from '../js/core/e2ee/SealedConversation.svelte';
import { Courier } from '../js/core/e2ee/courier.ts';
import { SealedRuntime, setSealedRuntime, type RuntimeDeps } from '../js/core/e2ee/runtime.ts';
import type { DeviceKey } from '../js/core/e2ee/passkey-key.ts';
import { DeliveryService, FakeDevice } from './helpers/e2ee-world.ts';

const DM = 'ada_bora';
const quiet = { lines() {}, standing() {}, trouble() {}, failed() {}, plain() {} };

beforeAll(async () => { await setLocale('en'); });
afterEach(() => { cleanup(); setSealedRuntime(null); });

function adaBrowser(server: DeliveryService, options: { key?: DeviceKey; available?: boolean } = {}) {
  const device = new FakeDevice('ada');
  const deps: RuntimeDeps = {
    available: async () => options.available ?? true,
    deviceKey: vi.fn(async () => options.key ?? { ok: true as const, key: 'k'.repeat(44), credential: 'c' }),
    client: async () => ({
      ask: (command) => device.ask(command),
      open: async () => ({ device: device.id, code: '24680 13579' }),
      terminate() {},
    }),
    post: async (id) => server.as('ada', id),
    user: () => 'ada',
  };
  const runtime = new SealedRuntime(deps);
  setSealedRuntime(runtime);
  return { runtime, device, deps };
}

async function person(server: DeliveryService, user: string) {
  const device = new FakeDevice(user);
  const courier = new Courier(device, server.as(user, device.id.device), device.id, quiet);
  await courier.register();
  courier.know(DM, true);
  return { device, courier };
}

const show = (props: Record<string, unknown> = {}) => render(SealedConversation, {
  props: { conversation: DM, direct: true, otherUserId: 'bora', otherName: 'Bora', nameOf: (id: string) => (id === 'bora' ? 'Bora' : id), ...props },
});

describe('an encrypted conversation on screen', () => {
  it('opens with the passkey, reads what Bora wrote and sends a reply', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const { runtime } = adaBrowser(server);
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    await waitFor(() => expect(runtime.phase.phase).toBe('open'));

    const bora = await person(server, 'bora');
    await bora.courier.begin(DM);
    await bora.courier.send(DM, 'hello Ada', 'b1');
    runtime.arrived(DM);
    expect(await screen.findByText('hello Ada')).toBeTruthy();
    expect(screen.getByText('Bora')).toBeTruthy();

    const box = await screen.findByRole('textbox', { name: 'Encrypted message…' });
    await fireEvent.input(box, { target: { value: 'hi Bora' } });
    await fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(async () => {
      await bora.courier.settle(DM);
      expect((await bora.courier.page(DM, null)).map((l) => l.entry.text)).toContain('hi Bora');
    });
    // Once Ada's device writes it, the line is no longer waiting.
    runtime.arrived(DM);
    await waitFor(() => expect(screen.queryByText('Sending…')).toBeNull());
    expect(screen.getAllByText('You').length).toBeGreaterThan(0);
  });

  it('shows the code of this browser until another device of Ada\'s lets it in, and compares safety codes', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const bora = await person(server, 'bora');
    // Ada's desktop is in the conversation before her browser comes.
    const desktop = await person(server, 'ada');
    await desktop.courier.begin(DM);
    await bora.courier.settle(DM);
    const { runtime, device } = adaBrowser(server);
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    await waitFor(() => expect(runtime.phase.phase).toBe('open'));
    expect((await screen.findByTestId('sealed-own-code')).textContent).toBe('24680 13579');
    expect(screen.queryByRole('textbox', { name: 'Encrypted message…' })).toBeNull();

    // The desktop lets the browser in by its code (the world's devices write a code as five letters and a length).
    await desktop.courier.admit(`${device.id.device.slice(0, 5)} 3`);
    runtime.arrived(DM);
    expect(await screen.findByRole('textbox', { name: 'Encrypted message…' })).toBeTruthy();

    await fireEvent.click(screen.getByText('Encryption on this browser'));
    await fireEvent.click(screen.getByRole('button', { name: 'Safety code' }));
    const code = await screen.findByTestId('sealed-safety-code');
    expect(code.textContent).not.toBe('');
    await fireEvent.click(screen.getByRole('button', { name: 'The codes are the same' }));
    expect(await screen.findByText('Compared')).toBeTruthy();
  });

  it('says what went wrong when another device cannot be let in', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const { runtime } = adaBrowser(server);
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    await waitFor(() => expect(runtime.phase.phase).toBe('open'));
    expect(screen.getByText('Code of this browser: 24680 13579')).toBeTruthy();
    const input = screen.getByLabelText('Let in another device of yours by its code');
    await fireEvent.input(input, { target: { value: '11111 1' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Let in' }));
    expect((await screen.findByRole('alert')).textContent).toContain('no encrypted conversation on this browser yet');
  });

  it('offers to begin anew when this browser stopped, and to come in again after another device began anew', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const { runtime } = adaBrowser(server);
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    await waitFor(() => expect(runtime.phase.phase).toBe('open'));
    await runtime.courier!.settle(DM, 'quiet');

    runtime.standing(DM, 'stopped');
    const restart = vi.spyOn(runtime.courier!, 'restart').mockResolvedValue();
    await fireEvent.click(await screen.findByRole('button', { name: 'Begin anew' }));
    expect(restart).toHaveBeenCalledWith(DM);

    runtime.standing(DM, 'behind');
    expect(await screen.findByText(/no longer kept/)).toBeTruthy();

    runtime.standing(DM, 'replaced');
    const rejoin = vi.spyOn(runtime.courier!, 'rejoin').mockResolvedValue();
    await fireEvent.click(await screen.findByRole('button', { name: 'Let in again' }));
    expect(rejoin).toHaveBeenCalledWith(DM);
  });

  it('warns when the other person\'s keys changed, and lets the person go on', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const { runtime } = adaBrowser(server);
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    await waitFor(() => expect(runtime.phase.phase).toBe('open'));
    await runtime.courier!.settle(DM, 'quiet');
    const trust = vi.spyOn(runtime.courier!, 'trust').mockResolvedValue('changed');
    const decide = vi.spyOn(runtime.courier!, 'decide').mockResolvedValue();
    vi.spyOn(runtime.courier!, 'safetyCode').mockResolvedValue('1234 5678');
    runtime.standing(DM, 'active');
    expect(await screen.findByText("Bora's keys changed. Compare the safety code again before you write.")).toBeTruthy();
    trust.mockResolvedValue('unverified');
    await fireEvent.click(screen.getByRole('button', { name: 'Go on without comparing' }));
    expect(decide).toHaveBeenCalledWith(DM, 'bora', '1234 5678', 'accept');
    await waitFor(() => expect(screen.queryByText(/keys changed/)).toBeNull());
  });

  it('marks a failed send, a deleted line and one this browser cannot read', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const { runtime, device } = adaBrowser(server);
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    await waitFor(() => expect(runtime.phase.phase).toBe('open'));
    await runtime.courier!.settle(DM, 'quiet');
    runtime.standing(DM, 'active');
    const send = vi.spyOn(runtime.courier!, 'send').mockImplementation(async (_c, _t, nonce) => { runtime.failed(DM, nonce, 'NOT_OPEN'); });
    const box = await screen.findByRole('textbox', { name: 'Encrypted message…' });
    await fireEvent.input(box, { target: { value: '   ' } });
    await fireEvent.keyDown(box, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    await fireEvent.input(box, { target: { value: 'will not go' } });
    await fireEvent.keyDown(box, { key: 'Enter', shiftKey: true });
    expect(send).not.toHaveBeenCalled();
    await fireEvent.submit(box.closest('form')!);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('alert')).toBeTruthy();

    const sender = device.id;
    runtime.lines(DM, [
      { position: 1, entry: { id: 'x', sender, at: 0, state: 'deleted' } },
      { position: 2, entry: { id: 'y', sender: null, at: 0, state: 'unreadable' } },
      { position: 3, entry: { id: 'z', sender: { user: 'cem', device: 'c'.repeat(32) }, at: 0, state: 'said', text: 'edited one', edited: true } },
    ], 'news');
    expect(await screen.findByText('Message deleted')).toBeTruthy();
    expect(screen.getByText('This message cannot be read on this browser.')).toBeTruthy();
    expect(screen.getByText('(edited)')).toBeTruthy();
    expect(screen.getByText('cem')).toBeTruthy();
  });

  it('says why it stayed closed, and that it cannot be had here', async () => {
    const server = new DeliveryService();
    for (const [reason, text] of [
      ['no-prf', /This passkey cannot give a key/],
      ['cancelled', /The passkey was not used/],
      ['failed', /could not be opened/],
    ] as const) {
      adaBrowser(server, { key: { ok: false, reason } });
      show();
      await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
      expect(await screen.findByText(text)).toBeTruthy();
      cleanup();
    }
    adaBrowser(server, { key: { ok: false, reason: 'unsupported' } });
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    expect(await screen.findByText(/cannot use a passkey/)).toBeTruthy();
    cleanup();

    adaBrowser(server, { available: false });
    show({ direct: false, otherUserId: null });
    expect(await screen.findByText(/cannot be read in this web app yet/)).toBeTruthy();
  });

  it('shows each trouble the courier reports', async () => {
    const server = new DeliveryService();
    server.room(DM, ['ada', 'bora']);
    const { runtime } = adaBrowser(server);
    show();
    await fireEvent.click(await screen.findByRole('button', { name: 'Open with your passkey' }));
    await waitFor(() => expect(runtime.phase.phase).toBe('open'));
    for (const [kind, text] of [
      ['store', /could not keep/], ['not-reached', /could not be reached/], ['nobody-ready', /Nobody else/],
      ['code-changed', /no longer the present one/], ['no-such-device', /No device of yours/], ['not-done', /could not be done/],
    ] as const) {
      runtime.trouble(kind);
      expect(await screen.findByText(text)).toBeTruthy();
    }
  });
});
