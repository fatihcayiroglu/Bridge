// A message read aloud by the device's own voice (D10-34-11): words, not addresses or programs; one message at a time,
// the same one again stops it; offered only where the device can speak.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { formatMessage } from '../js/core/messages/message-format.ts';
import { canReadAloud, spokenText, stopReadingAloud, toggleReadAloud, SPOKEN_MAX } from '../js/core/messages/read-aloud.ts';
import MessageRenderer from '../js/core/MessageRenderer.svelte';
import { setLocale } from '../js/core/i18n/index.ts';

class Utterance { onend: (() => void) | null = null; onerror: (() => void) | null = null; lang = ''; constructor(public text: string) {} }
let spoken: Utterance[];
let speaking = false;
const synth = { speak: vi.fn((u: Utterance) => { spoken.push(u); speaking = true; }), cancel: vi.fn(() => { speaking = false; }), get speaking() { return speaking; } };

beforeEach(() => {
  spoken = []; speaking = false; synth.speak.mockClear(); synth.cancel.mockClear();
  vi.stubGlobal('speechSynthesis', synth);
  vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
});
afterEach(() => { cleanup(); stopReadingAloud(); vi.unstubAllGlobals(); });

const words = (text: string) => spokenText(formatMessage(text), 'code', (host) => `a link to ${host}`);

describe('what is spoken', () => {
  it('reads words, names a link by its site and a program as code', () => {
    expect(words('**Hello** _there_, see https://www.example.com/a/very/long/path?x=1 now')).toBe('Hello there, see a link to example.com now');
    expect(words('Look:\n```js\nconst x = 1;\n```\nthat is all')).toMatch(/^Look: code\. that is all$/);
    expect(words('> quoted ~~gone~~ `inline`')).toBe('quoted gone inline');
    expect(words('<:party:123456> yay')).toBe('yay');
    expect(words('x'.repeat(SPOKEN_MAX + 50))).toHaveLength(SPOKEN_MAX);
    expect(spokenText([{ kind: 'link', href: 'not a url', text: 'named' }], 'code', () => 'x')).toBe('named');
    expect(spokenText([{ kind: 'link', href: 'https://a.example/', text: 'https://a.example/' }], 'code', (h) => `to ${h}`)).toBe('to a.example');
  });

  it('one message at a time, and the same one again stops it', () => {
    expect(canReadAloud()).toBe(true);
    expect(toggleReadAloud('m1', 'first', 'en-GB')).toBe(true);
    expect(spoken[0]).toMatchObject({ text: 'first', lang: 'en-GB' });
    expect(toggleReadAloud('m2', 'second', 'en')).toBe(true);
    expect(synth.cancel).toHaveBeenCalledTimes(2);
    expect(toggleReadAloud('m2', 'second', 'en')).toBe(false);
    expect(synth.speak).toHaveBeenCalledTimes(2);
    expect(toggleReadAloud('m3', '', 'en')).toBe(false);
    toggleReadAloud('m4', 'four', 'en');
    spoken.at(-1)!.onend!();
    speaking = true;
    expect(toggleReadAloud('m4', 'four', 'en')).toBe(true);
  });

  it('is not offered where the device cannot speak', () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('speechSynthesis', undefined);
    expect(canReadAloud()).toBe(false);
    expect(toggleReadAloud('m', 'x', 'en')).toBe(false);
  });
});

describe('the message action', () => {
  it('reads the author and the message in the language of the app', async () => {
    await setLocale('en');
    render(MessageRenderer, { message: { _id: 'm1', userId: 'u2', displayName: 'Ada', content: 'Hi **all**', createdAt: 1 }, currentUserId: 'me' } as never);
    await fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(spoken.at(-1)).toMatchObject({ text: 'Ada. Hi all' });
    expect(spoken.at(-1)!.lang).toMatch(/^en/);
    await fireEvent.click(screen.getByRole('button', { name: 'Read aloud' }));
    expect(synth.speak).toHaveBeenCalledTimes(1);
  });
});
