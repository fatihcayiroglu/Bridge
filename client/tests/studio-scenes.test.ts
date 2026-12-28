// D10-18-02 scenes and D10-18-07 overlays (js/core/studio/scenes.ts) and the share's source (core/media/screen-source.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_LAYERS, MAX_SCENES, PLACES,
  addLayer, addScene, defaultScenes, duplicateScene, loadScenes, moveLayer, normalizeLayer, normalizeRect, normalizeScene,
  removeLayer, removeScene, renameScene, saveScenes, sourcesNeeded, updateLayer, type Scene,
} from '../js/core/studio/scenes';
import { acquireScreen, nextShareIsOffered, offerNextShare } from '../js/core/media/screen-source';

const names = { screenAndCamera: 'Screen and camera', camera: 'Camera', brb: 'Back soon', brbText: 'Back in a moment' };
afterEach(() => { localStorage.clear(); offerNextShare(null); vi.restoreAllMocks(); });

describe('scenes', () => {
  it('start with three, and say which sources they need', () => {
    const scenes = defaultScenes(names);
    expect(scenes.map((s) => s.name)).toEqual(['Screen and camera', 'Camera', 'Back soon']);
    expect(sourcesNeeded(scenes[0])).toEqual({ screen: true, camera: true });
    expect(sourcesNeeded(scenes[1])).toEqual({ screen: false, camera: true });
    expect(sourcesNeeded(scenes[2])).toEqual({ screen: false, camera: false });
    expect(sourcesNeeded(undefined)).toEqual({ screen: false, camera: false });
    const hidden = updateLayer(scenes, 'scene-camera', 'l-camera-full', { visible: false });
    expect(sourcesNeeded(hidden[1])).toEqual({ screen: false, camera: false });
  });

  it('keep positions inside the picture and only what a layer of its kind has', () => {
    expect(normalizeRect({ x: -1, y: 2, w: 9, h: 'x' })).toEqual({ x: 0, y: 0.99, w: 1, h: expect.closeTo(0.01, 5) });
    expect(normalizeRect(null)).toEqual({ x: 0, y: 0, w: 1, h: 1 });
    expect(normalizeLayer({ kind: 'nope' })).toBeNull();
    expect(normalizeLayer(null)).toBeNull();
    const text = normalizeLayer({ id: 'bad id!', kind: 'text', text: ` hi\u0000there ${'x'.repeat(200)}`, size: 5, color: 'red', rect: PLACES.lowerThird });
    expect(text!.id).not.toBe('bad id!');
    expect(text!.text!.length).toBe(120);
    expect(text!.text!.startsWith('hi there')).toBe(true);
    expect(text!.size).toBe(0.3);
    expect(text!.color).toBe('#101820');
    expect(normalizeLayer({ kind: 'color', color: '#ABCDEF' })!.color).toBe('#abcdef');
    expect(normalizeLayer({ kind: 'camera', fit: 'cover' })!.fit).toBe('cover');
    expect(normalizeLayer({ kind: 'image', text: 'cat.png' })).toMatchObject({ text: 'cat.png', fit: 'contain' });
    expect(normalizeLayer({ kind: 'screen', visible: false })!.visible).toBe(false);
    expect(normalizeScene({ name: '   ' })).toBeNull();
    expect(normalizeScene('x')).toBeNull();
    expect(normalizeScene({ name: 'A', layers: Array.from({ length: 20 }, () => ({ kind: 'color' })) })!.layers).toHaveLength(MAX_LAYERS);
  });

  it('are kept on this device as layout, and an unreadable copy starts again', () => {
    const scenes = defaultScenes(names);
    saveScenes(scenes);
    const back = loadScenes(() => []);
    expect(back.map((s) => s.name)).toEqual(scenes.map((s) => s.name));
    localStorage.setItem('bridge_studio_scenes_v1', JSON.stringify([{ id: 'a', name: 'One' }, { id: 'a', name: 'Two' }, { nope: true }]));
    const twice = loadScenes(() => []);
    expect(twice.map((s) => s.name)).toEqual(['One', 'Two']);
    expect(new Set(twice.map((s) => s.id)).size).toBe(2);
    for (const bad of ['{', '[]', '{"a":1}']) {
      localStorage.setItem('bridge_studio_scenes_v1', bad);
      expect(loadScenes(() => defaultScenes(names))).toHaveLength(3);
    }
  });

  it('are added, copied, renamed and removed, never down to none', () => {
    let scenes: Scene[] = defaultScenes(names);
    scenes = addScene(scenes, ' Talk ');
    expect(scenes.at(-1)!.name).toBe('Talk');
    expect(addScene(scenes, '   ')).toHaveLength(4);
    scenes = duplicateScene(scenes, 'scene-screen-camera', 'Copy');
    expect(scenes[1]!.name).toBe('Copy');
    expect(scenes[1]!.layers.map((l) => l.kind)).toEqual(['screen', 'camera']);
    expect(scenes[1]!.layers[0]!.id).not.toBe(scenes[0]!.layers[0]!.id);
    expect(duplicateScene(scenes, 'missing', 'X')).toHaveLength(5);
    scenes = renameScene(scenes, 'scene-camera', 'Face');
    expect(scenes.find((s) => s.id === 'scene-camera')!.name).toBe('Face');
    expect(renameScene(scenes, 'scene-camera', '')).toEqual(scenes);
    scenes = removeScene(scenes, 'scene-camera');
    expect(scenes.some((s) => s.id === 'scene-camera')).toBe(false);
    const one = [scenes[0]!];
    expect(removeScene(one, one[0]!.id)).toHaveLength(1);
    let full: Scene[] = [];
    for (let i = 0; i < MAX_SCENES + 2; i += 1) full = addScene(full, `S${i}`);
    expect(full).toHaveLength(MAX_SCENES);
    expect(duplicateScene(full, full[0]!.id, 'more')).toHaveLength(MAX_SCENES);
  });

  it('have layers added, changed, moved and removed', () => {
    let scenes = defaultScenes(names);
    scenes = addLayer(scenes, 'scene-camera', { kind: 'text', rect: { ...PLACES.lowerThird }, visible: true, text: 'Ada' });
    const layer = scenes[1]!.layers.at(-1)!;
    expect(layer).toMatchObject({ kind: 'text', text: 'Ada' });
    scenes = updateLayer(scenes, 'scene-camera', layer.id, { text: 'Ada Lovelace', rect: { ...PLACES.title } });
    expect(scenes[1]!.layers.at(-1)).toMatchObject({ text: 'Ada Lovelace', rect: PLACES.title, kind: 'text', id: layer.id });
    scenes = moveLayer(scenes, 'scene-camera', layer.id, -1);
    expect(scenes[1]!.layers[0]!.id).toBe(layer.id);
    expect(moveLayer(scenes, 'scene-camera', layer.id, -1)).toEqual(scenes);
    expect(moveLayer(scenes, 'scene-camera', 'missing', 1)).toEqual(scenes);
    scenes = removeLayer(scenes, 'scene-camera', layer.id);
    expect(scenes[1]!.layers.map((l) => l.kind)).toEqual(['camera']);
    let crowded = scenes;
    for (let i = 0; i < MAX_LAYERS + 3; i += 1) crowded = addLayer(crowded, 'scene-camera', { kind: 'color', rect: { ...PLACES.full }, visible: true });
    expect(crowded[1]!.layers).toHaveLength(MAX_LAYERS);
    expect(addLayer(scenes, 'scene-camera', { kind: 'nope' as never, rect: { ...PLACES.full }, visible: true })[1]!.layers).toHaveLength(1);
  });
});

describe('what a share sends', () => {
  const track = (state = 'live') => ({ kind: 'video', readyState: state, stop: vi.fn() }) as unknown as MediaStreamTrack;
  const sound = { kind: 'audio', readyState: 'live', stop: vi.fn() } as unknown as MediaStreamTrack;

  it('asks the browser unless Studio offered its program, and an offer is used once', async () => {
    const browser = { getVideoTracks: () => [track()], getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    const getDisplayMedia = vi.fn(async () => browser);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia } });
    expect(await acquireScreen({ video: true, audio: false })).toBe(browser);
    const program = new MediaStream([track(), sound]);
    offerNextShare(program);
    expect(nextShareIsOffered()).toBe(true);
    expect(await acquireScreen({ video: true, audio: true })).toBe(program);
    expect(nextShareIsOffered()).toBe(false);
    expect(await acquireScreen({ video: true, audio: false })).toBe(browser);
    expect(getDisplayMedia).toHaveBeenCalledTimes(2);
  });

  it('sends no sound from the program when the share asked for none, and never an ended program', async () => {
    const browser = { getVideoTracks: () => [track()], getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia: vi.fn(async () => browser) } });
    const video = track();
    offerNextShare(new MediaStream([video, sound]));
    const sent = await acquireScreen({ video: true, audio: false });
    expect(sent.getVideoTracks()).toEqual([video]);
    expect(sent.getAudioTracks()).toEqual([]);
    offerNextShare(new MediaStream([track('ended')]));
    expect(nextShareIsOffered()).toBe(false);
    expect(await acquireScreen({ video: true })).toBe(browser);
  });
});
