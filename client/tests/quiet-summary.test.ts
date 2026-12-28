// Once a quiet time ends, what came in during it (D10-23-03): counts and the names the screen already showed, never what
// anybody wrote; the inbox opens from it, and it goes away on its own buttons or Escape.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { tick } from 'svelte';
import QuietSummary from '../js/core/wellbeing/QuietSummary.svelte';
import { mountQuietSummary } from '../js/core/wellbeing/quiet-summary-mount.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

const SUMMARY = { messages: 2, mentions: 1, calls: 3, names: ['Ann', 'Ben'], more: 0 };

afterEach(() => { cleanup(); BridgeRegistry.unregister('showInbox'); document.body.innerHTML = ''; });

describe('the summary after a quiet time', () => {
  it('counts each kind that came, and names who sent it', () => {
    render(QuietSummary, { summary: SUMMARY, onClose: vi.fn() });
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText(/Ann, Ben/)).toBeTruthy();
  });

  it('leaves out a kind that did not come, says how many more people sent something, and names nobody when none is known', () => {
    render(QuietSummary, { summary: { messages: 0, mentions: 4, calls: 0, names: ['Ann'], more: 2 }, onClose: vi.fn() });
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByText(/Ann/).textContent).toMatch(/2/);
    cleanup();
    render(QuietSummary, { summary: { messages: 1, mentions: 0, calls: 0, names: [], more: 0 }, onClose: vi.fn() });
    expect(document.querySelector('.field-note')).toBeNull();
  });

  it('opens the inbox where there is one, and closes on its buttons and on Escape', async () => {
    const onClose = vi.fn();
    render(QuietSummary, { summary: SUMMARY, onClose });
    const buttons = screen.getAllByRole('button');
    await fireEvent.click(buttons[0]!);
    expect(onClose).toHaveBeenCalledTimes(1);
    const showInbox = vi.fn();
    BridgeRegistry.register('showInbox', showInbox);
    await fireEvent.click(buttons[0]!);
    expect(showInbox).toHaveBeenCalledTimes(1);
    await fireEvent.click(buttons[1]!);
    await fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).toHaveBeenCalledTimes(3);
    await fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it('is put on the page only when there is a summary, and is taken away once closed', async () => {
    const done = vi.fn();
    mountQuietSummary(SUMMARY, done);
    await tick();
    expect(document.querySelector('[data-testid="quiet-summary"]')).not.toBeNull();
    await fireEvent.keyDown(window, { key: 'Escape' });
    await tick();
    expect(done).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-testid="quiet-summary"]')).toBeNull();
  });
});
