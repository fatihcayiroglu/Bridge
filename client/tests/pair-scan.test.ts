// Reading a new device's QR code with the camera (settings/tabs/PairScan.svelte, inside SessionsPart.svelte): it is offered only
// where it works, never asks for sound, and the camera is off as soon as it is not needed.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, unmount } from 'svelte';

const h = vi.hoisted(() => ({ answer: vi.fn(), detect: vi.fn(), camera: vi.fn(), stop: vi.fn() }));
vi.mock('../js/core/i18n/reactive.svelte.ts', async () => {
  const real = await vi.importActual<typeof import('../js/core/i18n/index.ts')>('../js/core/i18n/index.ts');
  return { t: real.t, localeTag: () => 'tr' };
});
vi.mock('../js/core/auth-compat.ts', () => ({ logout: vi.fn() }));
vi.mock('../js/core/pairing.ts', async (actual) => ({ ...await actual<typeof import('../js/core/pairing.ts')>(), answerCode: h.answer }));

import SessionsPart from '../js/core/settings/tabs/SessionsPart.svelte';
import { t } from '../js/core/i18n/index.ts';

let shown: ReturnType<typeof mount> | null = null;
const by = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const rest = () => vi.advanceTimersByTimeAsync(300);
const show = () => { shown = mount(SessionsPart, { target: document.body, props: { sessions: [], failed: false, notice: null, reload: async () => undefined } }); };

beforeEach(() => {
  vi.useFakeTimers();
  for (const mock of Object.values(h)) mock.mockReset();
  h.answer.mockResolvedValue({ ok: true, text: 'tamam' });
  h.detect.mockResolvedValue([]);
  h.camera.mockImplementation(async () => ({ getTracks: () => [{ stop: h.stop }] }));
  vi.stubGlobal('BarcodeDetector', class { detect = h.detect; });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: h.camera } });
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
});
afterEach(async () => {
  if (shown) await unmount(shown);
  shown = null; document.body.innerHTML = '';
  Reflect.deleteProperty(navigator, 'mediaDevices');
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers();
});

it('is not offered where the browser cannot read codes', () => {
  vi.stubGlobal('BarcodeDetector', undefined);
  show();
  expect(by('sec-pair-scan')).toBeNull();
  expect(by('sec-pair-code')).not.toBeNull();
});

it('reads the link of a code, turns the camera off and asks about it once', async () => {
  show();
  by('sec-pair-scan')!.click();
  await rest();
  expect(h.camera).toHaveBeenCalledExactlyOnceWith({ audio: false, video: { facingMode: { ideal: 'environment' } } });
  expect(by<HTMLVideoElement>('sec-pair-video')!.muted).toBe(true);
  // Another code in the picture is not one of ours.
  h.detect.mockResolvedValueOnce([{ rawValue: 'https://example.com/menu' }]);
  await rest();
  expect(h.answer).not.toHaveBeenCalled();
  h.detect.mockResolvedValue([{ rawValue: 'https://bridge.example/#pair=BCDFGHJK' }]);
  await rest();
  expect(h.answer).toHaveBeenCalledExactlyOnceWith('BCDFGHJK');
  expect(h.stop).toHaveBeenCalledOnce();
  expect(by('sec-pair-video')).toBeNull();
  expect(by('sec-pair-said')!.textContent).toBe('tamam');
});

it('a camera that is refused is said, and the code can be typed', async () => {
  h.camera.mockRejectedValue(new DOMException('', 'NotAllowedError'));
  show();
  by('sec-pair-scan')!.click();
  await rest();
  expect(by('sec-pair-said')!.textContent).toBe(t('pair_camera_failed'));
  expect(document.activeElement).toBe(by('sec-pair-code'));
});

it('the camera goes off when the scan is ended, and when it is allowed only after that', async () => {
  let give!: (stream: unknown) => void;
  h.camera.mockReturnValue(new Promise((done) => { give = done; }));
  show();
  by('sec-pair-scan')!.click();
  await rest();
  by('sec-pair-scan-stop')!.click();
  await rest();
  give({ getTracks: () => [{ stop: h.stop }] });
  await rest();
  expect(h.stop).toHaveBeenCalledOnce();
  expect(h.detect).not.toHaveBeenCalled();
  expect(by('sec-pair-code')).not.toBeNull();
});

it('the camera goes off when the settings are left', async () => {
  show();
  by('sec-pair-scan')!.click();
  await rest();
  await unmount(shown!); shown = null;
  expect(h.stop).toHaveBeenCalledOnce();
});
