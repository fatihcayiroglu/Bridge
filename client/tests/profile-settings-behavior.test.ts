// The profile page: when it can be saved, what it says, what it does when another device was faster, and the question before
// something typed is lost.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte';
import { t } from '../js/core/i18n/index.ts';

const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../js/core/product-dialog.ts', () => ({ confirmProductAction: confirm }));

import ProfileTab from '../js/core/settings/tabs/ProfileTab.svelte';
import PrivacyTab from '../js/core/settings/tabs/PrivacyTab.svelte';
import SettingsModal from '../js/core/settings/SettingsModal.svelte';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { createSettingsStore } from '../js/core/settings/stores/settingsStore.ts';
import { applyOwnChange } from '../js/core/own-changes.ts';
import { hasUnsaved, mayDiscard } from '../js/core/settings/unsaved.ts';

type Me = Record<string, unknown>;
const holder = globalThis as { currentUser?: Me };
let me: Me;

const open = (save: (patch: object) => Promise<boolean> = async () => true, error: string | null = null) => {
  const store = { save: vi.fn(save), error, setError: vi.fn() };
  return { store, view: render(ProfileTab, { props: { store: store as never } }) };
};
const type = (view: ReturnType<typeof open>['view'], value: string) =>
  fireEvent.input(view.getByLabelText(t('prf_display_name')), { target: { value } });
const button = (view: ReturnType<typeof open>['view']) => view.getByRole('button', { name: t('save') });

beforeEach(() => {
  me = { _id: 'u1', username: 'ada', displayName: 'Ada', presenceStatus: 'online', presenceVisibility: 'visible' };
  holder.currentUser = me;
  BridgeRegistry.register('getMe', (() => holder.currentUser) as never);
  confirm.mockReset().mockResolvedValue(true);
});
afterEach(() => { cleanup(); delete holder.currentUser; for (const k of ['getMe', 'socket']) BridgeRegistry.unregister(k); });

describe('the name', () => {
  it('can be saved only when it is another one and the server would take it', async () => {
    const { view, store } = open();
    expect(button(view)).toBeDisabled();
    await type(view, ' Ada ');
    expect(button(view)).toBeDisabled();
    await type(view, '   ');
    expect(button(view)).toBeDisabled();
    expect(view.getByRole('alert')).toHaveTextContent(t('prf_name_empty'));
    await type(view, 'x'.repeat(33));
    expect(button(view)).toBeDisabled();
    expect(view.getByRole('alert')).toHaveTextContent('32');
    expect(view.getByLabelText(t('prf_display_name'))).toHaveAttribute('aria-invalid', 'true');
    await type(view, ' Grace  Hopper ');
    expect(view.queryByRole('alert')).toBeNull();
    await fireEvent.click(button(view));
    expect(store.save).toHaveBeenCalledWith({ displayName: 'Grace Hopper' });
    await waitFor(() => expect(view.getByTestId('profile-said')).toHaveTextContent(t('ui_saved')));
    expect(view.getByLabelText(t('prf_display_name'))).toHaveValue('Grace Hopper');
    expect(me.displayName).toBe('Grace Hopper');
    expect(hasUnsaved()).toBe(false);
  });

  it('a refusal is said next to the button, and what was typed stays', async () => {
    const { view, store } = open(async () => false, 'No connection');
    await type(view, 'Grace');
    await fireEvent.click(button(view));
    await waitFor(() => expect(view.getByRole('alert')).toHaveTextContent('No connection'));
    expect(store.setError).toHaveBeenCalledWith(null); // not a second time below the page
    expect(view.getByLabelText(t('prf_display_name'))).toHaveValue('Grace');
    expect(button(view)).toBeEnabled();
    await type(view, 'Grace H');
    expect(view.queryByTestId('profile-said')).toBeNull();
  });

  it('what is typed while it is being saved is neither lost nor called saved', async () => {
    let answer!: (ok: boolean) => void;
    const { view } = open(() => new Promise((resolve) => { answer = resolve; }));
    await type(view, 'Grace');
    await fireEvent.click(button(view));
    await type(view, 'Grace Hopper');
    answer(true);
    await waitFor(() => expect(button(view)).toBeEnabled());
    expect(view.getByLabelText(t('prf_display_name'))).toHaveValue('Grace Hopper');
    expect(hasUnsaved()).toBe(true);
  });
});

describe('another device of the same person', () => {
  it('changes the page that shows the name and the presence', async () => {
    const { view } = open();
    applyOwnChange({ displayName: 'Grace', presenceStatus: 'dnd', presenceVisibility: 'hidden' });
    await waitFor(() => expect(view.getByLabelText(t('prf_display_name'))).toHaveValue('Grace'));
    expect(view.getByRole('radio', { checked: true })).toHaveTextContent(t('status_dnd'));
    expect(me).toMatchObject({ displayName: 'Grace', presenceStatus: 'dnd', presenceVisibility: 'hidden' });
    expect(button(view)).toBeDisabled();
  });

  it('does not take away what is being typed, and says so', async () => {
    const { view } = open();
    await type(view, 'Mine');
    applyOwnChange({ displayName: 'Theirs' });
    await waitFor(() => expect(view.getByText(t('prf_name_elsewhere', undefined, { name: 'Theirs' }))).toBeInTheDocument());
    expect(view.getByLabelText(t('prf_display_name'))).toHaveValue('Mine');
    expect(button(view)).toBeEnabled();
  });

  it('does not take what it does not know', () => {
    applyOwnChange({ presenceStatus: 'god', presenceVisibility: 7, displayName: null, isAdmin: true });
    applyOwnChange(null);
    expect(me).toEqual({ _id: 'u1', username: 'ada', displayName: 'Ada', presenceStatus: 'online', presenceVisibility: 'visible' });
  });

  it('moves the switch on the privacy page, unless it was moved here', async () => {
    const view = render(PrivacyTab, { props: { store: createSettingsStore('privacy') } });
    const pressed = () => view.container.querySelector(`[aria-label="${t('surface_cevrimici_durumu_kapat')}"]`) !== null
      || view.queryByRole('button', { name: 'Çevrimiçi durumu kapat' }) !== null;
    expect(pressed()).toBe(true);
    applyOwnChange({ presenceVisibility: 'hidden' });
    await waitFor(() => expect(pressed()).toBe(false));
    expect(hasUnsaved()).toBe(false);
  });
});

describe('the presence', () => {
  it('is one stop for Tab; arrows move, and only Space or Enter chooses', async () => {
    const emit = vi.fn((_event: string, _payload: object, ack: (r: object) => void) => ack({ ok: true, status: 'idle' }));
    BridgeRegistry.register('socket', { connected: true, emit } as never);
    const { view } = open();
    const all = view.getAllByRole('radio');
    expect(all.map((r) => r.tabIndex)).toEqual([0, -1, -1, -1]);
    all[0]!.focus();
    await fireEvent.keyDown(all[0]!, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(all[1]);
    expect(emit).not.toHaveBeenCalled();
    await fireEvent.keyDown(all[1]!, { key: 'End' });
    expect(document.activeElement).toBe(all[3]);
    await fireEvent.keyDown(all[3]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(all[0]);
    await fireEvent.click(all[1]!);
    await waitFor(() => expect(all[1]).toHaveAttribute('aria-checked', 'true'));
    expect(all[1]!.querySelector('.presence-check')).not.toBeNull(); // not told by colour alone
    expect(all[0]!.querySelector('.presence-check')).toBeNull();
  });
});

describe('leaving with something typed', () => {
  it('asks once, and stays when the person wants to go on', async () => {
    const { view } = open();
    expect(await mayDiscard()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    await type(view, 'Grace');
    confirm.mockResolvedValue(false);
    expect(await Promise.all([mayDiscard(), mayDiscard()])).toEqual([false, false]);
    expect(confirm).toHaveBeenCalledTimes(1);
    const leaving = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(leaving);
    expect(leaving.defaultPrevented).toBe(true);
    view.unmount();
    expect(hasUnsaved()).toBe(false);
  });

  it('closing the settings, Escape and another page all ask', async () => {
    const onClose = vi.fn();
    const store = createSettingsStore('profile');
    const view = render(SettingsModal, { props: { store, onClose } as never });
    await waitFor(() => expect(view.getByLabelText(t('prf_display_name'))).toBeInTheDocument());
    await fireEvent.input(view.getByLabelText(t('prf_display_name')), { target: { value: 'Grace' } });
    confirm.mockResolvedValue(false);
    await fireEvent.keyDown(view.getByRole('dialog'), { key: 'Escape' });
    await fireEvent.click(document.getElementById('tab-privacy')!);
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
    expect(view.getByLabelText(t('prf_display_name'))).toHaveValue('Grace');
    confirm.mockResolvedValue(true);
    await fireEvent.keyDown(view.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
