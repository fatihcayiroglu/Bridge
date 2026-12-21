// P8-07 — on-device transcription UI: the Settings opt-in and the channel voice player's Transcribe action.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, fireEvent, waitFor, cleanup } from '@testing-library/svelte';
import TranscriptionSettings from '../js/core/voice/transcription/TranscriptionSettings.svelte';
import VoiceMessagePlayer from '../js/core/voice/VoiceMessagePlayer.svelte';
import { createTranscriptionRuntime, setTranscriptionRuntime, type TranscriptionRuntime } from '../js/core/voice/transcription/runtime.ts';
import { TranscriptionError, type EngineDownloadProgress, type EngineStatus } from '../js/core/voice/transcription/local-transcription.ts';
import type { WhisperEngineDeps } from '../js/core/voice/transcription/whisper-engine.ts';
import { BridgeRegistry } from '../js/core/bridge-registry.ts';

class MemStorage implements Storage {
  private m = new Map<string, string>();
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  key(i: number) { return [...this.m.keys()][i] ?? null; }
  removeItem(k: string) { this.m.delete(k); }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
}

function fakeRuntime(initial: EngineStatus, opts: { refreshTo?: EngineStatus; decode?: boolean } = {}) {
  const storage = new MemStorage();
  const deps = { assetBase: () => 'b/', fetch: vi.fn(), caches: {} as CacheStorage, digest: vi.fn(), createWorker: vi.fn(), supported: () => true } as unknown as WhisperEngineDeps;
  const rt: TranscriptionRuntime = createTranscriptionRuntime(deps, storage, opts.decode === false ? null : async () => ({ sampleRate: 16000, numberOfChannels: 1, length: 4, getChannelData: () => new Float32Array(4) }));
  let status: EngineStatus = initial;
  let download: ((p: (x: EngineDownloadProgress) => void, s: AbortSignal) => Promise<void>) = async (p) => { p({ loadedBytes: 30, totalBytes: 60 }); status = 'ready'; };
  vi.spyOn(rt.engine, 'status').mockImplementation(() => status);
  vi.spyOn(rt.engine, 'refresh').mockImplementation(async () => { status = opts.refreshTo ?? status; return status; });
  vi.spyOn(rt.engine, 'downloadSize').mockReturnValue(59_004_620);
  vi.spyOn(rt.engine, 'download').mockImplementation((p, s) => download(p, s));
  vi.spyOn(rt.engine, 'remove').mockImplementation(async () => { status = 'absent'; });
  vi.spyOn(rt.engine, 'transcribe').mockResolvedValue('bir iki üç');
  return { rt, storage, setDownload: (fn: typeof download) => { download = fn; }, setStatus: (s: EngineStatus) => { status = s; } };
}

beforeEach(() => { BridgeRegistry.register('getMe', () => ({ _id: 'acct1' })); });
afterEach(() => { cleanup(); setTranscriptionRuntime(null); vi.restoreAllMocks(); });

describe('TranscriptionSettings', () => {
  it('is off by default and states the download size before anything is fetched', async () => {
    const { rt } = fakeRuntime('absent');
    const ui = render(TranscriptionSettings, { runtime: rt });
    const root = ui.getByTestId('transcription-settings');
    expect(root.dataset.optedIn).toBe('false');
    await waitFor(() => expect(root.textContent).toContain('59'));
    expect(rt.engine.download).not.toHaveBeenCalled();
  });

  it('turning it on downloads with progress, then shows it is on; turning it off removes the model', async () => {
    const { rt, setDownload, storage } = fakeRuntime('absent');
    let finish!: () => void;
    setDownload((p) => new Promise<void>((res) => { p({ loadedBytes: 30, totalBytes: 60 }); finish = () => { res(); }; }));
    const ui = render(TranscriptionSettings, { runtime: rt });
    await fireEvent.click(ui.getByTestId('transcription-enable'));
    await waitFor(() => expect(ui.container.querySelector('progress')!.getAttribute('value')).toBe('50'));
    (rt.engine.status as any).mockImplementation(() => 'ready');
    finish();
    await waitFor(() => expect(ui.getByTestId('transcription-settings').dataset.status).toBe('ready'));
    expect(ui.getByTestId('transcription-settings').dataset.optedIn).toBe('true');
    expect(storage.getItem('bridge.transcription.optin.acct1')).toBe('1');
    await fireEvent.click(ui.getByTestId('transcription-disable'));
    await waitFor(() => expect(ui.getByTestId('transcription-settings').dataset.optedIn).toBe('false'));
    expect(rt.engine.remove).toHaveBeenCalled();
    expect(storage.getItem('bridge.transcription.optin.acct1')).toBeNull();
  });

  it('cancel stops the download without an error and leaves it off', async () => {
    const { rt, setDownload } = fakeRuntime('absent');
    setDownload((_p, signal) => new Promise<void>((_res, rej) => signal.addEventListener('abort', () => rej(new TranscriptionError('cancelled')))));
    const ui = render(TranscriptionSettings, { runtime: rt });
    await fireEvent.click(ui.getByTestId('transcription-enable'));
    await fireEvent.click(await ui.findByTestId('transcription-cancel'));
    await waitFor(() => expect(ui.getByTestId('transcription-settings').dataset.optedIn).toBe('false'));
    expect(ui.queryByRole('alert')).toBeNull();
  });

  it('progress without a known total, the default size, and a second click while busy', async () => {
    const { rt, setDownload } = fakeRuntime('absent');
    (rt.engine.downloadSize as any).mockReturnValue(null);
    let finish!: () => void;
    setDownload((p) => new Promise<void>((res) => { p({ loadedBytes: 5, totalBytes: null }); finish = res; }));
    const ui = render(TranscriptionSettings, { runtime: rt });
    expect(ui.getByTestId('transcription-settings').textContent).toContain('59');
    const btn = ui.getByTestId('transcription-enable');
    await fireEvent.click(btn);
    await fireEvent.click(btn);
    await waitFor(() => expect(ui.container.querySelector('progress')!.getAttribute('value')).toBe('0'));
    expect(rt.engine.download).toHaveBeenCalledTimes(1);
    finish();
  });

  it('a failed download says so and can be retried or turned off', async () => {
    const { rt, setDownload } = fakeRuntime('absent');
    setDownload(async () => { throw new Error('integrity_failed'); });
    const ui = render(TranscriptionSettings, { runtime: rt });
    await fireEvent.click(ui.getByTestId('transcription-enable'));
    await ui.findByRole('alert');
    expect(ui.getByTestId('transcription-enable')).toBeTruthy();
    await fireEvent.click(ui.getByTestId('transcription-disable'));
    await waitFor(() => expect(ui.getByTestId('transcription-settings').dataset.optedIn).toBe('false'));
  });

  it('says unavailable when the server or device cannot do it', async () => {
    const { rt } = fakeRuntime('absent', { refreshTo: 'unsupported' });
    const ui = render(TranscriptionSettings, { runtime: rt });
    await ui.findByTestId('transcription-unavailable');
    expect(ui.queryByTestId('transcription-enable')).toBeNull();
  });

  it('uses the app runtime when none is given', () => {
    const { rt } = fakeRuntime('unsupported');
    setTranscriptionRuntime(rt);
    const ui = render(TranscriptionSettings);
    expect(ui.getByTestId('transcription-unavailable')).toBeTruthy();
  });
});

describe('voice player Transcribe action', () => {
  const SRC = '/uploads/vm_1234_deadbeef.webm';
  const audioResponse = () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/webm' } });

  function optedInRuntime(status: EngineStatus = 'ready', decode = true) {
    const f = fakeRuntime(status, { decode });
    f.storage.setItem('bridge.transcription.optin.acct1', '1');
    setTranscriptionRuntime(f.rt);
    return f;
  }

  it('is never offered on a DM player or when not opted in', async () => {
    optedInRuntime();
    const dm = render(VoiceMessagePlayer, { src: SRC, waveform: null, duration: 3 });
    await new Promise((r) => setTimeout(r, 0));
    expect(dm.queryByTestId('voice-transcribe')).toBeNull();
    cleanup();
    setTranscriptionRuntime(fakeRuntime('ready').rt);
    const notOpted = render(VoiceMessagePlayer, { src: SRC, messageId: 'm1', transcribable: true, loadMeta: async () => null });
    await new Promise((r) => setTimeout(r, 0));
    expect(notOpted.queryByTestId('voice-transcribe')).toBeNull();
  });

  it('transcribes on request through the authenticated fetch and shows a labelled, stored transcript', async () => {
    const { rt } = optedInRuntime();
    const apiFetch = vi.fn(async () => audioResponse());
    BridgeRegistry.register('apiFetch', apiFetch);
    const ui = render(VoiceMessagePlayer, { src: SRC, messageId: 'm1', transcribable: true, loadMeta: async () => null });
    await fireEvent.click(await ui.findByTestId('voice-transcribe'));
    const out = await ui.findByTestId('voice-transcript');
    expect(out.textContent).toContain('bir iki üç');
    expect(apiFetch.mock.calls[0][0]).toBe(`${location.origin}${SRC}`);
    expect(rt.engine.transcribe).toHaveBeenCalledTimes(1);
    cleanup();
    // a stored transcript is shown again without re-running the model
    const again = render(VoiceMessagePlayer, { src: SRC, messageId: 'm1', transcribable: true, loadMeta: async () => null });
    expect((await again.findByTestId('voice-transcript')).textContent).toContain('bir iki üç');
    expect(again.queryByTestId('voice-transcribe')).toBeNull();
    expect(rt.engine.transcribe).toHaveBeenCalledTimes(1);
    // sign-out drops it from the screen
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    await waitFor(() => expect(again.queryByTestId('voice-transcript')).toBeNull());
  });

  it('reports a failure (no fetch, bad audio, engine error)', async () => {
    optedInRuntime('ready', false);
    BridgeRegistry.register('apiFetch', undefined as never);
    const ui = render(VoiceMessagePlayer, { src: SRC, messageId: 'm2', transcribable: true, loadMeta: async () => null });
    await fireEvent.click(await ui.findByTestId('voice-transcribe'));
    await waitFor(() => expect(ui.getByRole('alert').textContent).toBeTruthy());
    BridgeRegistry.register('apiFetch', vi.fn(async () => audioResponse()));
    await fireEvent.click(ui.getByTestId('voice-transcribe'));
    await waitFor(() => expect(ui.getAllByRole('alert').length).toBeGreaterThan(0));
    expect(ui.queryByTestId('voice-transcript')).toBeNull();
  });

  it('one transcription at a time per player; leaving the page cancels it; no account shows no saved text', async () => {
    const { rt } = optedInRuntime();
    let release!: (v: string) => void;
    (rt.engine.transcribe as any).mockImplementation(() => new Promise<string>((r) => { release = r; }));
    BridgeRegistry.register('apiFetch', vi.fn(async () => audioResponse()));
    const ui = render(VoiceMessagePlayer, { src: SRC, messageId: 'm4', transcribable: true, loadMeta: async () => null });
    const btn = await ui.findByTestId('voice-transcribe');
    await fireEvent.click(btn);
    await fireEvent.click(btn);
    await waitFor(() => expect(rt.engine.transcribe).toHaveBeenCalledTimes(1));
    ui.unmount();
    release('late');
    await new Promise((r) => setTimeout(r, 0));
    BridgeRegistry.register('getMe', () => null);
    const anon = render(VoiceMessagePlayer, { src: SRC, messageId: 'm4', transcribable: true, loadMeta: async () => null });
    await new Promise((r) => setTimeout(r, 0));
    expect(anon.queryByTestId('voice-transcript')).toBeNull();
  });

  it('a failure after leaving the page is not reported', async () => {
    const { rt } = optedInRuntime();
    let fail!: (e: Error) => void;
    (rt.engine.transcribe as any).mockImplementation(() => new Promise<string>((_r, j) => { fail = j; }));
    BridgeRegistry.register('apiFetch', vi.fn(async () => audioResponse()));
    const ui = render(VoiceMessagePlayer, { src: SRC, messageId: 'm5', transcribable: true, loadMeta: async () => null });
    await fireEvent.click(await ui.findByTestId('voice-transcribe'));
    await waitFor(() => expect(rt.engine.transcribe).toHaveBeenCalled());
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    fail(new Error('x'));
    await new Promise((r) => setTimeout(r, 0));
    expect(ui.queryByRole('alert')).toBeNull();
  });

  it('a broken runtime hides the action instead of breaking the player', async () => {
    setTranscriptionRuntime({ get service() { throw new Error('x'); } } as unknown as TranscriptionRuntime);
    const ui = render(VoiceMessagePlayer, { src: SRC, messageId: 'm3', transcribable: true, loadMeta: async () => null });
    await new Promise((r) => setTimeout(r, 0));
    expect(ui.queryByTestId('voice-transcribe')).toBeNull();
  });
});
