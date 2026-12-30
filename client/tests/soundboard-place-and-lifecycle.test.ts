import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { t } from '../js/core/i18n/index.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';
import { closeSoundboardPanel, initSoundboardSocket, openSoundboard, playSound, stopSoundboard } from '../js/soundboard.ts';

const apiFetch = vi.fn();
const toast = vi.fn();
let server = { _id: 's1' };
class AudioStub {
  static all: AudioStub[] = [];
  volume = 1; onended: (() => void) | null = null; onerror: (() => void) | null = null;
  pause = vi.fn(); play = vi.fn(async () => undefined);
  constructor(public src = '') { AudioStub.all.push(this); }
}
const answer = (items: unknown[], more: object = {}) => ({ ok: true, status: 200, json: async () => ({ items, nextCursor: null, canManage: false, ...more }) });
const sound = (n: number, more: object = {}) => ({ _id: `snd-${n}`, name: `Sound ${n}`, emoji: '🔊', url: `/uploads/soundboard/${n}.ogg`, scope: 'server', category: 'Server', ...more });
const flush = async () => { for (let i = 0; i < 4; i += 1) await Promise.resolve(); await new Promise((done) => setTimeout(done, 0)); };
const star = (id: string) => document.querySelector<HTMLButtonElement>(`[data-soundboard-action="favorite"][data-sound-id="${id}"]`)!;
const box = (one: Element, top: number, bottom: number) => { one.getBoundingClientRect = () => ({ top, bottom, height: bottom - top, left: 0, right: 300, width: 300, x: 0, y: top, toJSON: () => ({}) }); };

beforeEach(() => {
  stopSoundboard(); closeSoundboardPanel(); localStorage.clear(); AudioStub.all.length = 0;
  document.body.innerHTML = '<div class="main-content"><div id="msg-input-wrap"></div></div>';
  server = { _id: 's1' }; apiFetch.mockReset(); toast.mockReset();
  vi.stubGlobal('Audio', AudioStub); vi.stubGlobal('toast', toast); vi.stubGlobal('matchMedia', () => ({ matches: false }));
  BridgeRegistry.register('apiFetch', apiFetch as never);
  BridgeRegistry.register('getCurrentServer', (() => server) as never);
  BridgeRegistry.register('rtc', { isInVoice: () => true, currentChannelId: 'v1' } as never);
  BridgeRegistry.register('socket', { emit: vi.fn() } as never);
});
afterEach(() => { stopSoundboard(); closeSoundboardPanel(); BridgeRegistry.unregister('getCurrentServer'); vi.unstubAllGlobals(); });

describe('where the soundboard stands', () => {
  it('stands on the message composer, also when that grows', async () => {
    const chat = document.querySelector('.main-content')!; const composer = document.getElementById('msg-input-wrap')!;
    box(chat, 0, 500); box(composer, 440, 500);
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard();
    const panel = document.getElementById('soundboard-panel')!;
    expect(panel.style.getPropertyValue('--soundboard-composer')).toBe('60px');
    const reply = document.createElement('div'); reply.className = 'composer-context'; box(reply, 400, 440); chat.append(reply);
    window.dispatchEvent(new Event('resize'));
    expect(panel.style.getPropertyValue('--soundboard-composer')).toBe('100px');
  });

  it('watches the composer only while it is open', async () => {
    const seen: Element[] = []; const ended = vi.fn();
    vi.stubGlobal('ResizeObserver', class { constructor(public run: () => void) {} observe(one: Element) { seen.push(one); this.run(); } disconnect = ended; });
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard();
    const strip = document.querySelector('.soundboard-categories')!;
    expect(seen).toEqual([document.querySelector('.main-content'), document.getElementById('msg-input-wrap'), strip, ...strip.querySelectorAll('.soundboard-category')]);
    closeSoundboardPanel();
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it('says there are more collections once the strip itself becomes narrower than its tabs', async () => {
    let resized: (() => void) | null = null;
    vi.stubGlobal('ResizeObserver', class { constructor(run: () => void) { resized = run; } observe() {} disconnect() {} });
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard();
    const strip = document.querySelector<HTMLElement>('.soundboard-categories')!; const frame = strip.parentElement!;
    expect(frame.hasAttribute('data-more-after')).toBe(false);
    // No window resize: only the strip's own box changes, as a slow engine reports it later.
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 600 });
    Object.defineProperty(strip, 'clientWidth', { configurable: true, value: 300 });
    resized!();
    expect(frame.hasAttribute('data-more-after')).toBe(true);
    expect(frame.hasAttribute('data-more-before')).toBe(false);
    Object.defineProperty(strip, 'scrollWidth', { configurable: true, value: 300 });
    resized!();
    expect(frame.hasAttribute('data-more-after')).toBe(false);
    closeSoundboardPanel();
  });

  it('does not bring up the keyboard of a touch screen', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard(); await flush();
    expect(document.activeElement).toBe(document.querySelector('[data-soundboard-action="close"]'));
  });

  it('says on which side there are more collections, and brings the chosen one into view', async () => {
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard();
    const strip = document.querySelector<HTMLElement>('.soundboard-categories')!; const frame = strip.parentElement!;
    Object.defineProperties(strip, { scrollWidth: { value: 460 }, clientWidth: { value: 320 } });
    strip.dispatchEvent(new Event('scroll'));
    expect([frame.hasAttribute('data-more-before'), frame.hasAttribute('data-more-after')]).toEqual([false, true]);
    strip.scrollLeft = 140; strip.dispatchEvent(new Event('scroll'));
    expect([frame.hasAttribute('data-more-before'), frame.hasAttribute('data-more-after')]).toEqual([true, false]);
    const last = document.getElementById('soundboard-tab-global')!; last.scrollIntoView = vi.fn();
    last.click(); await flush();
    expect(last.scrollIntoView).toHaveBeenCalled();
    expect(last).toHaveAttribute('aria-selected', 'true');
  });

  it('gives the upload button a sign, words and a name, and shows it only to who may manage', async () => {
    apiFetch.mockResolvedValueOnce(answer([]));
    await openSoundboard();
    const upload = () => document.querySelector<HTMLButtonElement>('[data-soundboard-action="open-upload"]')!;
    expect(upload().hidden).toBe(true);
    closeSoundboardPanel();
    apiFetch.mockResolvedValueOnce(answer([], { canManage: true }));
    await openSoundboard();
    expect(upload().hidden).toBe(false);
    expect(upload().disabled).toBe(false);
    expect(upload()).toHaveAttribute('aria-label', t('snd_add_sound'));
    expect(upload().querySelector('.soundboard-upload-plus')?.textContent).toBe('+');
    expect(upload().querySelector('.soundboard-upload-words')?.textContent).toBe(t('snd_add_sound'));
    // The sign must not be drawn by ::after: that is the invisible press effect of every .btn.
    const css = fs.readFileSync(path.join(__dirname, '../css/modules/stage-onboarding.css'), 'utf8');
    expect(css).not.toMatch(/\.soundboard-upload::after/);
  });

  it('has one owner of where it stands: an older rule by id would win over it and lay it on the composer', () => {
    const folder = path.join(__dirname, '../css/modules');
    for (const file of fs.readdirSync(folder).filter((name) => name.endsWith('.css'))) {
      const css = fs.readFileSync(path.join(folder, file), 'utf8');
      for (const [, body] of css.matchAll(/#soundboard-panel\s*\{([^}]*)\}/g)) expect(body, file).not.toMatch(/\b(bottom|inset|top|height|width)\s*:/);
    }
    // And the part of the page it is put into is there.
    expect(fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8')).toContain('class="main-content"');
  });
});

describe('the keyboard stays where it is', () => {
  it('on the star that was pressed, and on the next one when a favourite leaves the favourites', async () => {
    apiFetch.mockResolvedValueOnce(answer([sound(1), sound(2)]));
    await openSoundboard();
    apiFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    star('snd-2').focus(); star('snd-2').click(); await flush();
    expect(document.activeElement).toBe(star('snd-2'));
    expect(star('snd-2')).toHaveAttribute('aria-pressed', 'true');

    apiFetch.mockResolvedValueOnce(answer([sound(1, { favorite: true }), sound(2, { favorite: true })]));
    document.getElementById('soundboard-tab-favorites')!.click(); await flush();
    apiFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    star('snd-1').focus(); star('snd-1').click(); await flush();
    expect(star('snd-1')).toBeNull();
    expect(document.activeElement).toBe(star('snd-2'));
    // The last one: nothing is left but the collection itself.
    apiFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) });
    star('snd-2').click(); await flush();
    expect(document.activeElement).toBe(document.getElementById('soundboard-tab-favorites'));
  });

  it('asks once while a star is being changed', async () => {
    apiFetch.mockResolvedValueOnce(answer([sound(1)]));
    await openSoundboard(); apiFetch.mockClear();
    let done!: (value: unknown) => void; apiFetch.mockReturnValueOnce(new Promise((resolve) => { done = resolve; }));
    star('snd-1').click(); star('snd-1').click();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    done({ ok: true, status: 200, json: async () => ({}) }); await flush();
    expect(star('snd-1')).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('when the call, the server or the account is left', () => {
  const heard = { channelId: 'v1', soundId: 'x', soundUrl: '/uploads/soundboard/x.ogg', soundName: 'X', playedBy: { id: 'u2', displayName: 'Bo' } };
  const socket = () => { const on = new Map<string, (value: unknown) => void>(); initSoundboardSocket({ on: (event: string, run: (value: unknown) => void) => on.set(event, run), off: vi.fn(), emit: vi.fn() } as never); return on; };

  it('stops every sound with the voice channel and asks again what may be played', async () => {
    const on = socket();
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard(); playSound('snd-1'); await flush(); on.get('soundboard:play')!(heard);
    expect(AudioStub.all).toHaveLength(2);
    apiFetch.mockClear();
    document.dispatchEvent(new CustomEvent('bridge:voice-left')); await flush();
    expect(AudioStub.all.every((one) => one.pause.mock.calls.length === 1)).toBe(true);
    expect(document.querySelector('.sound-btn.playing')).toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });

  it('plays one sound at a time even when a browser keeps an overtaken one, and an overtaken one is no failure', async () => {
    apiFetch.mockResolvedValue(answer([sound(1), sound(2)]));
    await openSoundboard();
    let refuse: (why: Error) => void = () => undefined;
    const first = new Promise<undefined>((_, no) => { refuse = no; });
    vi.stubGlobal('Audio', class extends AudioStub { constructor(src = '') { super(src); if (AudioStub.all.length === 1) this.play = vi.fn(() => first); } });
    playSound('snd-1'); playSound('snd-2'); await flush();
    expect(AudioStub.all[0]!.pause).toHaveBeenCalled();
    refuse(Object.assign(new Error('The play() request was interrupted'), { name: 'AbortError' })); await flush();
    expect(toast).not.toHaveBeenCalledWith(expect.anything(), 'error');
    playSound('snd-1'); await flush();
    expect(AudioStub.all.slice(0, -1).every((one) => one.pause.mock.calls.length >= 1)).toBe(true);
  });

  it('closes when another server is opened, and stays for another channel of the same', async () => {
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard();
    document.dispatchEvent(new CustomEvent('bridge:channel-selected'));
    expect(document.getElementById('soundboard-panel')).not.toBeNull();
    server = { _id: 's2' }; document.dispatchEvent(new CustomEvent('bridge:channel-selected'));
    expect(document.getElementById('soundboard-panel')).toBeNull();
  });

  it('leaves nothing open and nothing sounding after signing out', async () => {
    const on = socket();
    apiFetch.mockResolvedValue(answer([sound(1)]));
    await openSoundboard(); on.get('soundboard:play')!({ ...heard, soundId: 'y' });
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    expect(document.getElementById('soundboard-panel')).toBeNull();
    expect(AudioStub.all[0]!.pause).toHaveBeenCalled();
  });
});
