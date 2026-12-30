// Bridge Studio's window (js/core/studio/StudioPanel.svelte): D10-18-02, -07, -11, -12, -13, -14, -15, -16.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { tick } from 'svelte';
import { setLocale } from '../js/core/i18n/index';
import { BridgeRegistry } from '../js/core/bridge-registry';

const rtc = { startScreenShare: vi.fn(async () => true), stopScreenShare: vi.fn(), screenSharing: false, isInVoice: vi.fn(() => true) };
let rtcPresent = true;
vi.mock('../js/core/globals.ts', () => ({ getRtc: () => (rtcPresent ? rtc : null) }));
const trimTake = vi.fn();
vi.mock('../js/core/studio/recorder.ts', async (orig) => ({ ...(await orig<typeof import('../js/core/studio/recorder')>()), trimTake: (...a: unknown[]) => trimTake(...a), trimmingAvailable: () => true }));

import StudioPanel from '../js/core/studio/StudioPanel.svelte';
import { nextShareIsOffered, offerNextShare } from '../js/core/media/screen-source';

beforeAll(async () => { await setLocale('en'); });

function track(kind: 'audio' | 'video') {
  const listeners: Record<string, Array<() => void>> = {};
  return {
    kind, readyState: 'live', stop: vi.fn(function (this: { readyState: string }) { this.readyState = 'ended'; }),
    addEventListener: (type: string, fn: () => void) => { (listeners[type] ??= []).push(fn); },
    fire: (type: string) => listeners[type]?.forEach((fn) => fn()),
  };
}
function mediaStream(kinds: Array<'audio' | 'video'>) {
  const tracks = kinds.map(track);
  return { tracks, getTracks: () => tracks, getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'), getVideoTracks: () => tracks.filter((t) => t.kind === 'video') } as unknown as MediaStream & { tracks: ReturnType<typeof track>[] };
}

class FakeAudioContext {
  currentTime = 0;
  private node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
  private param = () => ({ value: 0, setTargetAtTime: vi.fn() });
  createMediaStreamSource() { return this.node(); }
  createBiquadFilter() { return { ...this.node(), type: '', frequency: this.param(), Q: this.param(), gain: this.param() }; }
  createDynamicsCompressor() { return { ...this.node(), threshold: this.param(), ratio: this.param(), knee: this.param(), attack: this.param(), release: this.param() }; }
  createGain() { return { ...this.node(), gain: this.param() }; }
  createAnalyser() { return { ...this.node(), fftSize: 8, getFloatTimeDomainData: (b: Float32Array) => b.fill(0.1) }; }
  createMediaStreamDestination() { const s = mediaStream(['audio']); return { ...this.node(), stream: s }; }
  async close() {}
}
class FakeRecorder {
  static isTypeSupported = () => true;
  state = 'inactive'; mimeType = 'video/webm';
  ondataavailable: ((e: { data: Blob }) => void) | null = null; onstop: (() => void) | null = null;
  constructor(public stream: MediaStream) {}
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['x']) }); this.onstop?.(); }
}

const getDisplayMedia = vi.fn();
const getUserMedia = vi.fn();
let canvasStreams: Array<ReturnType<typeof mediaStream>> = [];

beforeEach(() => {
  localStorage.clear();
  rtcPresent = true; rtc.screenSharing = false;
  rtc.startScreenShare.mockReset().mockResolvedValue(true);
  rtc.stopScreenShare.mockReset();
  rtc.isInVoice.mockReset().mockReturnValue(true);
  getDisplayMedia.mockReset().mockImplementation(async () => mediaStream(['video', 'audio']));
  getUserMedia.mockReset().mockImplementation(async (c: MediaStreamConstraints) => mediaStream(c.video ? ['video'] : ['audio']));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia, getUserMedia } });
  (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as Record<string, unknown>).MediaRecorder = FakeRecorder;
  canvasStreams = [];
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({ fillRect: vi.fn(), drawImage: vi.fn(), fillText: vi.fn(), measureText: () => ({ width: 10 }), save: vi.fn(), restore: vi.fn() })) as never;
  (HTMLCanvasElement.prototype as unknown as { captureStream: () => MediaStream }).captureStream = () => { const s = mediaStream(['video']); canvasStreams.push(s); return s; };
  HTMLMediaElement.prototype.play = vi.fn(async () => undefined) as never;
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterEach(() => { cleanup(); offerNextShare(null); delete (globalThis as Record<string, unknown>).MediaRecorder; vi.restoreAllMocks(); });

async function openIt() {
  render(StudioPanel);
  BridgeRegistry.call('openStudio');
  await tick();
  return screen.getByTestId('studio');
}
const note = () => screen.getByTestId('studio-note').textContent ?? '';
const sceneNames = () => screen.getAllByTestId('studio-scene').map((b) => b.textContent?.trim());

describe('Studio', () => {
  it('opens with its scenes and closes with Esc, letting go of every capture', async () => {
    const studio = await openIt();
    expect(sceneNames()).toEqual(['Screen and camera', 'Camera', 'Back soon']);
    expect(screen.getByText(/This scene shows a screen/)).toBeTruthy();
    await fireEvent.click(screen.getByTestId('studio-pick-screen'));
    await waitFor(() => expect(note()).toBe('The screen is in Studio now.'));
    const shared = (await getDisplayMedia.mock.results[0]!.value) as ReturnType<typeof mediaStream>;
    expect(screen.getByTestId('studio-strip-screen')).toBeTruthy();
    await fireEvent.keyDown(studio.querySelector('.studio')!, { key: 'Escape' });
    expect(screen.queryByTestId('studio')).toBeNull();
    expect(shared.tracks.every((t) => t.stop.mock.calls.length > 0)).toBe(true);
    BridgeRegistry.call('openStudio');
    await tick();
    expect(screen.getByTestId('studio')).toBeTruthy();
    await fireEvent.click(screen.getByTestId('studio-close'));
    expect(screen.queryByTestId('studio')).toBeNull();
  });

  it('adds, renames, copies, shows and removes scenes, and keeps them on this device', async () => {
    await openIt();
    await fireEvent.click(screen.getByTestId('studio-add-scene'));
    expect(sceneNames()).toContain('Scene 4');
    const renameButtons = screen.getAllByRole('button', { name: 'New name of the scene' });
    await fireEvent.click(renameButtons[3]!);
    const input = screen.getByTestId('studio-rename-input') as HTMLInputElement;
    await fireEvent.input(input, { target: { value: 'Talk' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    expect(sceneNames()).toContain('Talk');
    await fireEvent.click(screen.getAllByRole('button', { name: 'New name of the scene' })[0]!);
    await fireEvent.keyDown(screen.getByTestId('studio-rename-input'), { key: 'Escape' });
    expect(sceneNames()[0]).toBe('Screen and camera');
    await fireEvent.click(screen.getByRole('button', { name: 'Make a copy of Talk' }));
    expect(sceneNames()).toContain('Talk (copy)');
    await fireEvent.click(screen.getByRole('button', { name: 'Show Camera now' }));
    expect(note()).toBe('Now showing Camera.');
    expect(screen.getByText(/This scene shows a camera/)).toBeTruthy();
    await fireEvent.click(screen.getByRole('button', { name: 'Remove the scene Camera' }));
    expect(sceneNames()).not.toContain('Camera');
    expect(JSON.parse(localStorage.getItem('bridge_studio_scenes_v1')!).map((s: { name: string }) => s.name)).not.toContain('Camera');
  });

  it('adds and changes layers of the scene being edited', async () => {
    await openIt();
    await fireEvent.click(screen.getAllByTestId('studio-scene')[2]!); // Back soon
    for (const kind of ['text', 'image', 'color', 'camera', 'screen']) await fireEvent.click(screen.getByTestId(`studio-add-${kind}`));
    const layers = () => [...document.querySelectorAll<HTMLElement>('.studio-layer')];
    expect(layers().map((l) => l.dataset.kind)).toEqual(['screen', 'camera', 'color', 'image', 'text', 'text', 'color']);
    const top = layers()[0]!;
    const place = top.querySelector('select')!;
    await fireEvent.change(place, { target: { value: 'topLeft' } });
    expect((layers()[0]!.querySelector('select') as HTMLSelectElement).value).toBe('topLeft');
    await fireEvent.click(layers()[0]!.querySelector('input[type="checkbox"]')!);
    expect((layers()[0]!.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(false);
    const textLayer = layers().find((l) => l.dataset.kind === 'text')!;
    await fireEvent.change(textLayer.querySelector('.studio-text')!, { target: { value: 'Ada' } });
    await fireEvent.change(textLayer.querySelector('input[type="color"]')!, { target: { value: '#ffffff' } });
    const picture = layers().find((l) => l.dataset.kind === 'image')!.querySelector('input[type="file"]') as HTMLInputElement;
    Object.defineProperty(picture, 'files', { configurable: true, value: [new File(['x'], 'cat.png', { type: 'image/png' })] });
    await fireEvent.change(picture);
    expect(screen.getByText('Picture: cat.png')).toBeTruthy();
    Object.defineProperty(picture, 'files', { configurable: true, value: [new File(['x'], 'notes.txt', { type: 'text/plain' })] });
    await fireEvent.change(picture);
    await fireEvent.click(layers()[0]!.querySelector('[aria-label="Move to the back"]')!);
    expect(layers()[1]!.dataset.kind).toBe('screen');
    await fireEvent.click(layers()[1]!.querySelector('[aria-label="Move to the front"]')!);
    expect(layers()[0]!.dataset.kind).toBe('screen');
    await fireEvent.click(screen.getByRole('button', { name: 'Remove the layer Screen' }));
    expect(layers().some((l) => l.dataset.kind === 'screen')).toBe(false);
    const saved = JSON.parse(localStorage.getItem('bridge_studio_scenes_v1')!)[2];
    expect(saved.layers.find((l: { kind: string }) => l.kind === 'image').text).toBe('cat.png');
  });

  it('takes sources only when asked, mixes their sound and says when one is refused', async () => {
    await openIt();
    expect(screen.getByText(/Add a screen with its sound/)).toBeTruthy();
    await fireEvent.click(screen.getByTestId('studio-pick-camera'));
    await waitFor(() => expect(note()).toBe('The camera is on.'));
    await fireEvent.click(screen.getByTestId('studio-pick-input'));
    await waitFor(() => expect(note()).toBe('The sound input is in the mix.'));
    const strip = screen.getByTestId('studio-strip-input');
    const boxes = strip.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    for (const box of boxes) await fireEvent.click(box);
    await fireEvent.input(strip.querySelectorAll('input[type="range"]')[0]!, { target: { value: '150' } });
    const gate = screen.getByText(/Closes below/);
    await fireEvent.input(gate.querySelector('input')!, { target: { value: '-30' } });
    expect(screen.getByText(/Closes below -30 dB/)).toBeTruthy();
    const eq = strip.querySelectorAll<HTMLInputElement>('input[type="range"]');
    await fireEvent.input(eq[eq.length - 1]!, { target: { value: '4' } });
    expect(screen.getByText(/High 4 dB/)).toBeTruthy();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Stop' })[1]!); // the input
    expect(screen.queryByTestId('studio-strip-input')).toBeNull();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Stop' })[0]!); // the camera
    getDisplayMedia.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    await fireEvent.click(screen.getByTestId('studio-pick-screen'));
    await waitFor(() => expect(note()).toBe('The browser did not give Studio that source.'));
    getUserMedia.mockRejectedValue(new DOMException('no', 'NotAllowedError'));
    await fireEvent.click(screen.getByTestId('studio-pick-camera'));
    await waitFor(() => expect(note()).toBe('The browser did not give Studio that source.'));
    await fireEvent.click(screen.getByTestId('studio-pick-input'));
    await waitFor(() => expect(note()).toBe('The browser did not give Studio that source.'));
  });

  it('follows a picked screen that the browser ends', async () => {
    await openIt();
    await fireEvent.click(screen.getByTestId('studio-pick-screen'));
    await waitFor(() => expect(screen.getByTestId('studio-strip-screen')).toBeTruthy());
    const shared = (await getDisplayMedia.mock.results[0]!.value) as ReturnType<typeof mediaStream>;
    shared.tracks[0]!.fire('ended');
    await tick();
    expect(screen.queryByTestId('studio-strip-screen')).toBeNull();
  });

  it('shares its program to the voice channel and stops, and says why it cannot', async () => {
    await openIt();
    rtcPresent = false;
    await fireEvent.click(screen.getByTestId('studio-go-live'));
    expect(note()).toBe('Join a voice channel first to share there.');
    rtcPresent = true;
    rtc.screenSharing = true;
    await fireEvent.click(screen.getByTestId('studio-go-live'));
    expect(note()).toBe('You are already sharing a screen. Stop it first.');
    rtc.screenSharing = false;
    rtc.startScreenShare.mockResolvedValueOnce(false);
    await fireEvent.click(screen.getByTestId('studio-go-live'));
    await waitFor(() => expect(note()).toBe('The share did not start.'));
    expect(nextShareIsOffered()).toBe(false);
    await fireEvent.click(screen.getByTestId('studio-go-live'));
    await waitFor(() => expect(screen.getByTestId('studio-live')).toBeTruthy());
    expect(rtc.startScreenShare).toHaveBeenLastCalledWith('1080p', false);
    // Closed while live: the window hides, the share goes on.
    await fireEvent.click(screen.getByTestId('studio-close'));
    expect(screen.getByTestId('studio').hidden).toBe(true);
    BridgeRegistry.call('openStudio');
    await tick();
    await fireEvent.click(screen.getByTestId('studio-stop-live'));
    expect(rtc.stopScreenShare).toHaveBeenCalled();
    expect(note()).toBe('Studio is no longer shared.');
    // A share that ends its own way ends Studio's live state too.
    await fireEvent.click(screen.getByTestId('studio-go-live'));
    await waitFor(() => expect(screen.getByTestId('studio-live')).toBeTruthy());
    canvasStreams.at(-1)!.tracks[0]!.fire('ended');
    await tick();
    expect(screen.queryByTestId('studio-live')).toBeNull();
  });

  it('records, also the microphone apart, then saves, trims and deletes takes', async () => {
    await openIt();
    await fireEvent.click(screen.getByTestId('studio-separate-voice'));
    await fireEvent.click(screen.getByTestId('studio-rec-start'));
    await waitFor(() => expect(screen.getByTestId('studio-rec')).toBeTruthy());
    expect(note()).toBe('Recording.');
    await fireEvent.click(screen.getByTestId('studio-stop-rec'));
    await waitFor(() => expect(screen.getAllByTestId('studio-take')).toHaveLength(2));
    expect(note()).toBe('Recording stopped: 2 file(s) ready to save.');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]!);
    expect(click).toHaveBeenCalled();
    await fireEvent.click(screen.getAllByRole('button', { name: 'Trim' })[0]!);
    trimTake.mockResolvedValueOnce(null);
    await fireEvent.click(screen.getByRole('button', { name: 'Make a trimmed copy' }));
    await waitFor(() => expect(note()).toBe('The trimmed copy could not be made.'));
    trimTake.mockResolvedValueOnce({ id: 'trimmed', part: 'program', blob: new Blob(['y']), mimeType: 'video/webm', startedAt: 0, durationMs: 1000 });
    await fireEvent.click(screen.getByRole('button', { name: 'Make a trimmed copy' }));
    await waitFor(() => expect(screen.getAllByTestId('studio-take')).toHaveLength(3));
    expect(note()).toBe('The trimmed copy is ready.');
    for (const del of screen.getAllByRole('button', { name: 'Delete' })) await fireEvent.click(del);
    expect(screen.queryAllByTestId('studio-take')).toHaveLength(0);
  });

  it('records without the microphone when it is refused, and closed while recording keeps going', async () => {
    await openIt();
    getUserMedia.mockRejectedValue(new DOMException('no', 'NotAllowedError'));
    await fireEvent.click(screen.getByTestId('studio-separate-voice'));
    await fireEvent.click(screen.getByTestId('studio-rec-start'));
    await waitFor(() => expect(screen.getByTestId('studio-rec')).toBeTruthy());
    await fireEvent.click(screen.getByTestId('studio-close'));
    expect(screen.getByTestId('studio').hidden).toBe(true);
    BridgeRegistry.call('openStudio');
    await tick();
    await fireEvent.click(screen.getByTestId('studio-stop-rec'));
    await waitFor(() => expect(screen.getAllByTestId('studio-take')).toHaveLength(1));
  });

  it('says when the program cannot be captured, for sharing or recording, and works without sound mixing', async () => {
    delete (HTMLCanvasElement.prototype as unknown as { captureStream?: unknown }).captureStream;
    delete (globalThis as Record<string, unknown>).AudioContext;
    await openIt();
    // No sound mixing in this browser: a picked input is still taken, and has no strip to show.
    await fireEvent.click(screen.getByTestId('studio-pick-input'));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    expect(document.querySelectorAll('.studio-strip')).toHaveLength(0);
    await fireEvent.click(screen.getByTestId('studio-go-live'));
    await waitFor(() => expect(note()).toBe('The share did not start.'));
    expect(rtc.startScreenShare).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByTestId('studio-rec-start'));
    await waitFor(() => expect(note()).toBe('This browser could not record.'));
    expect(screen.queryByTestId('studio-rec')).toBeNull();
  });

  it('a second picture in one layer lets go of the first', async () => {
    await openIt();
    await fireEvent.click(screen.getByTestId('studio-add-image'));
    const picture = document.querySelector<HTMLInputElement>('.studio-layer[data-kind="image"] input[type="file"]')!;
    for (const name of ['one.png', 'two.png']) {
      Object.defineProperty(picture, 'files', { configurable: true, value: [new File(['x'], name, { type: 'image/png' })] });
      await fireEvent.change(picture);
    }
    expect(screen.getByText('Picture: two.png')).toBeTruthy();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:x');
  });

  it('says when this browser cannot record', async () => {
    delete (globalThis as Record<string, unknown>).MediaRecorder;
    await openIt();
    expect(screen.queryByTestId('studio-rec-start')).toBeNull();
    expect(screen.queryByTestId('studio-clips')).toBeNull();
    expect(screen.getByTestId('studio-go-live')).toBeTruthy();
  });

  it('keeps the last moments only after it is asked, shows that it does, and makes a clip to save or put in the message box', async () => {
    await openIt();
    expect(screen.queryByTestId('studio-clip-badge')).toBeNull();
    expect(screen.queryByTestId('studio-clip')).toBeNull();
    await fireEvent.change(screen.getByTestId('studio-clip-length'), { target: { value: '15' } });
    await fireEvent.click(screen.getByTestId('studio-clip-on'));
    await waitFor(() => expect(screen.getByTestId('studio-clip-badge')).toBeTruthy());
    expect(note()).toBe('Clip buffer on: the last 15 seconds are kept.');
    const bufferStream = canvasStreams.at(-1)!;
    await fireEvent.click(screen.getByTestId('studio-clip'));
    await waitFor(() => expect(screen.getAllByTestId('studio-take')).toHaveLength(1));
    expect(note()).toMatch(/^Clip ready: \d+ seconds\.$/);
    expect(screen.getByTestId('studio-take').textContent).toContain('Clip');

    const attached: File[] = [];
    BridgeRegistry.register('attachFile', (file: File) => { attached.push(file); return true; });
    await fireEvent.click(screen.getByTestId('studio-clip-send'));
    expect(attached).toHaveLength(1);
    expect(attached[0]!.name).toMatch(/^Bridge clip \d{4}-\d{2}-\d{2} \d{2}\.\d{2}\.\d{2}\.webm$/);
    expect(attached[0]!.type).toBe('video/webm');
    expect(note()).toBe('The clip is in the message box; close Studio and press Send to post it.');
    BridgeRegistry.register('attachFile', () => false);
    await fireEvent.click(screen.getByTestId('studio-clip-send'));
    expect(note()).toBe('The clip could not be added; a channel must be open and the file under 25 MB.');
    BridgeRegistry.unregister('attachFile');

    await fireEvent.click(screen.getByTestId('studio-clip-off'));
    expect(screen.queryByTestId('studio-clip-badge')).toBeNull();
    expect(note()).toBe('Clip buffer off; what it held is gone.');
    expect(bufferStream.tracks.every((t) => t.readyState === 'ended')).toBe(true);
    // The clip it made stays until it is deleted.
    expect(screen.getAllByTestId('studio-take')).toHaveLength(1);
  });

  it('closing Studio turns the clip buffer off when nothing is live, and a buffer that cannot start says so', async () => {
    await openIt();
    await fireEvent.click(screen.getByTestId('studio-clip-on'));
    await waitFor(() => expect(screen.getByTestId('studio-clip-badge')).toBeTruthy());
    const bufferStream = canvasStreams.at(-1)!;
    await fireEvent.click(screen.getByTestId('studio-close'));
    expect(bufferStream.tracks.every((t) => t.readyState === 'ended')).toBe(true);
    BridgeRegistry.call('openStudio');
    await tick();
    expect(screen.queryByTestId('studio-clip-badge')).toBeNull();
    delete (HTMLCanvasElement.prototype as unknown as { captureStream?: unknown }).captureStream;
    await fireEvent.click(screen.getByTestId('studio-clip-on'));
    expect(note()).toBe('This browser could not record.');
    expect(screen.queryByTestId('studio-clip-badge')).toBeNull();
  });
});
