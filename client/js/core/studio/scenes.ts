// D10-18-02 scene management and D10-18-07 overlays — what Bridge Studio's picture is made of.
//
// A scene is a named arrangement of layers, drawn bottom to top: a captured screen, a camera, a colour, a text and a
// picture from this device. Positions are fractions of the picture (0 to 1), so a scene looks the same at any size.
// Scenes are kept on this device only, as layout: never the pictures, the text of a screen or anything captured. A
// picture layer keeps only a name; its file is chosen again on another visit, and nothing is uploaded.

export const LAYER_KINDS = ['screen', 'camera', 'color', 'text', 'image'] as const;
export type LayerKind = (typeof LAYER_KINDS)[number];

export interface Rect { x: number; y: number; w: number; h: number }

export interface Layer {
  id: string;
  kind: LayerKind;
  rect: Rect;
  visible: boolean;
  /** text: the words; image: the file's name, for the person only. */
  text?: string;
  /** color layers and the box behind a text: a CSS colour of the form #rrggbb. */
  color?: string;
  /** text: size as a fraction of the picture's height. */
  size?: number;
  /** camera and screen: draw the whole source inside the rect (contain) or fill it (cover). */
  fit?: 'contain' | 'cover';
}

export interface Scene { id: string; name: string; layers: Layer[] }

export const MAX_SCENES = 12;
export const MAX_LAYERS = 10;
export const MAX_TEXT = 120;
export const MAX_NAME = 40;
const STORAGE_KEY = 'bridge_studio_scenes_v1';

/** Where a layer can be put with one choice, instead of numbers. */
export const PLACES: Readonly<Record<string, Rect>> = Object.freeze({
  full: { x: 0, y: 0, w: 1, h: 1 },
  topLeft: { x: 0.02, y: 0.03, w: 0.28, h: 0.28 },
  topRight: { x: 0.7, y: 0.03, w: 0.28, h: 0.28 },
  bottomLeft: { x: 0.02, y: 0.69, w: 0.28, h: 0.28 },
  bottomRight: { x: 0.7, y: 0.69, w: 0.28, h: 0.28 },
  lowerThird: { x: 0.04, y: 0.78, w: 0.6, h: 0.14 },
  title: { x: 0.1, y: 0.4, w: 0.8, h: 0.2 },
  left: { x: 0, y: 0, w: 0.5, h: 1 },
  right: { x: 0.5, y: 0, w: 0.5, h: 1 },
});
export type PlaceName = keyof typeof PLACES;

const clamp = (n: unknown, lo: number, hi: number, fallback: number): number => {
  const v = typeof n === 'number' && Number.isFinite(n) ? n : fallback;
  return Math.min(hi, Math.max(lo, v));
};

let counter = 0;
export function newId(prefix: string): string {
  counter += 1;
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID().slice(0, 8) : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${random}-${counter}`;
}

export function normalizeRect(raw: unknown): Rect {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const x = clamp(r.x, 0, 0.99, 0);
  const y = clamp(r.y, 0, 0.99, 0);
  const w = clamp(r.w, 0.01, 1 - x, 1 - x);
  const h = clamp(r.h, 0.01, 1 - y, 1 - y);
  return { x, y, w, h };
}

const COLOR = /^#[0-9a-f]{6}$/i;
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '');

export function normalizeLayer(raw: unknown): Layer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!(LAYER_KINDS as readonly string[]).includes(r.kind as string)) return null;
  const kind = r.kind as LayerKind;
  const layer: Layer = {
    id: typeof r.id === 'string' && /^[\w-]{1,64}$/.test(r.id) ? r.id : newId('layer'),
    kind,
    rect: normalizeRect(r.rect),
    visible: r.visible !== false,
  };
  if (kind === 'text') {
    layer.text = text(r.text, MAX_TEXT);
    layer.size = clamp(r.size, 0.03, 0.3, 0.08);
    layer.color = typeof r.color === 'string' && COLOR.test(r.color) ? r.color.toLowerCase() : '#101820';
  }
  if (kind === 'color') layer.color = typeof r.color === 'string' && COLOR.test(r.color) ? r.color.toLowerCase() : '#101820';
  if (kind === 'image') layer.text = text(r.text, MAX_NAME);
  if (kind === 'screen' || kind === 'camera' || kind === 'image') layer.fit = r.fit === 'cover' ? 'cover' : 'contain';
  return layer;
}

export function normalizeScene(raw: unknown): Scene | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const name = text(r.name, MAX_NAME);
  if (!name) return null;
  const layers = (Array.isArray(r.layers) ? r.layers : []).map(normalizeLayer).filter((l): l is Layer => l !== null).slice(0, MAX_LAYERS);
  return { id: typeof r.id === 'string' && /^[\w-]{1,64}$/.test(r.id) ? r.id : newId('scene'), name, layers };
}

/** The scenes a person starts with: names come from the caller, in the person's language. */
export function defaultScenes(names: { screenAndCamera: string; camera: string; brb: string; brbText: string }): Scene[] {
  return [
    { id: 'scene-screen-camera', name: names.screenAndCamera, layers: [
      { id: 'l-screen', kind: 'screen', rect: { ...PLACES.full }, visible: true, fit: 'contain' },
      { id: 'l-camera', kind: 'camera', rect: { ...PLACES.bottomRight }, visible: true, fit: 'cover' },
    ] },
    { id: 'scene-camera', name: names.camera, layers: [
      { id: 'l-camera-full', kind: 'camera', rect: { ...PLACES.full }, visible: true, fit: 'cover' },
    ] },
    { id: 'scene-brb', name: names.brb, layers: [
      { id: 'l-brb-bg', kind: 'color', rect: { ...PLACES.full }, visible: true, color: '#101820' },
      { id: 'l-brb-text', kind: 'text', rect: { ...PLACES.title }, visible: true, text: names.brbText, size: 0.09, color: '#101820' },
    ] },
  ];
}

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function loadScenes(fallback: () => Scene[]): Scene[] {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? 'null');
    if (Array.isArray(parsed)) {
      const scenes = parsed.map(normalizeScene).filter((s): s is Scene => s !== null).slice(0, MAX_SCENES);
      if (scenes.length) return uniqueIds(scenes);
    }
  } catch { /* An unreadable copy starts again from the defaults. */ }
  return fallback();
}

export function saveScenes(scenes: readonly Scene[]): void {
  try { storage()?.setItem(STORAGE_KEY, JSON.stringify(scenes.slice(0, MAX_SCENES))); } catch { /* full storage: kept for this visit */ }
}

function uniqueIds(scenes: Scene[]): Scene[] {
  const seen = new Set<string>();
  return scenes.map((scene) => {
    const id = seen.has(scene.id) ? newId('scene') : scene.id;
    seen.add(id);
    return { ...scene, id };
  });
}

// ── Changes. Each returns a new list and leaves the old one as it was. ──────

export function addScene(scenes: readonly Scene[], name: string): Scene[] {
  const clean = text(name, MAX_NAME);
  if (!clean || scenes.length >= MAX_SCENES) return [...scenes];
  return [...scenes, { id: newId('scene'), name: clean, layers: [] }];
}

export function duplicateScene(scenes: readonly Scene[], id: string, name: string): Scene[] {
  const from = scenes.find((s) => s.id === id);
  const clean = text(name, MAX_NAME);
  if (!from || !clean || scenes.length >= MAX_SCENES) return [...scenes];
  const copy: Scene = { id: newId('scene'), name: clean, layers: from.layers.map((l) => ({ ...l, id: newId('layer'), rect: { ...l.rect } })) };
  const at = scenes.indexOf(from) + 1;
  return [...scenes.slice(0, at), copy, ...scenes.slice(at)];
}

export function renameScene(scenes: readonly Scene[], id: string, name: string): Scene[] {
  const clean = text(name, MAX_NAME);
  if (!clean) return [...scenes];
  return scenes.map((s) => (s.id === id ? { ...s, name: clean } : s));
}

/** A last scene is kept: Studio always has something to show. */
export function removeScene(scenes: readonly Scene[], id: string): Scene[] {
  if (scenes.length <= 1) return [...scenes];
  return scenes.filter((s) => s.id !== id);
}

export function addLayer(scenes: readonly Scene[], sceneId: string, layer: Omit<Layer, 'id'>): Scene[] {
  return scenes.map((s) => {
    if (s.id !== sceneId || s.layers.length >= MAX_LAYERS) return s;
    const clean = normalizeLayer({ ...layer, id: newId('layer') });
    return clean ? { ...s, layers: [...s.layers, clean] } : s;
  });
}

export function updateLayer(scenes: readonly Scene[], sceneId: string, layerId: string, change: Partial<Omit<Layer, 'id' | 'kind'>>): Scene[] {
  return scenes.map((s) => {
    if (s.id !== sceneId) return s;
    return { ...s, layers: s.layers.map((l) => {
      if (l.id !== layerId) return l;
      return normalizeLayer({ ...l, ...change, id: l.id, kind: l.kind }) ?? l;
    }) };
  });
}

export function removeLayer(scenes: readonly Scene[], sceneId: string, layerId: string): Scene[] {
  return scenes.map((s) => (s.id === sceneId ? { ...s, layers: s.layers.filter((l) => l.id !== layerId) } : s));
}

/** Moves a layer one step up (towards the front) or down (towards the back). */
export function moveLayer(scenes: readonly Scene[], sceneId: string, layerId: string, step: -1 | 1): Scene[] {
  return scenes.map((s) => {
    if (s.id !== sceneId) return s;
    const at = s.layers.findIndex((l) => l.id === layerId);
    const to = at + step;
    if (at < 0 || to < 0 || to >= s.layers.length) return s;
    const layers = [...s.layers];
    [layers[at], layers[to]] = [layers[to]!, layers[at]!];
    return { ...s, layers };
  });
}

/** Which sources a scene needs captured: Studio asks for a screen or a camera only when a visible layer shows one. */
export function sourcesNeeded(scene: Scene | undefined): { screen: boolean; camera: boolean } {
  const visible = scene?.layers.filter((l) => l.visible) ?? [];
  return { screen: visible.some((l) => l.kind === 'screen'), camera: visible.some((l) => l.kind === 'camera') };
}
