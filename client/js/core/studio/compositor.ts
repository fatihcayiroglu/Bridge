// D10-18-02 and D10-18-07 — draws a scene onto Studio's canvas, which is what a share from Studio sends.
//
// The loop runs on a timer, not on animation frames, so the picture keeps moving while the Bridge window is behind
// another one (a browser stops animation frames for a hidden tab, and a share would freeze). It draws only what is
// there: a source that is not captured is left out, never guessed at.

import type { Layer, Rect, Scene } from './scenes.ts';

export interface StudioSources {
  screen?: CanvasImageSource | null;
  camera?: CanvasImageSource | null;
  /** Pictures from this device, by layer id. */
  images?: ReadonlyMap<string, CanvasImageSource>;
}

type Size = { width: number; height: number };

function sourceSize(source: CanvasImageSource): Size | null {
  const s = source as Partial<HTMLVideoElement & HTMLImageElement & HTMLCanvasElement & ImageBitmap>;
  const width = s.videoWidth || s.naturalWidth || s.width || 0;
  const height = s.videoHeight || s.naturalHeight || s.height || 0;
  return width > 0 && height > 0 ? { width: Number(width), height: Number(height) } : null;
}

/** Where a source of one shape goes in a box of another: all of it inside (contain), or the box filled (cover). */
export function fitInto(source: Size, box: { x: number; y: number; w: number; h: number }, fit: 'contain' | 'cover'): { sx: number; sy: number; sw: number; sh: number; dx: number; dy: number; dw: number; dh: number } {
  const scale = fit === 'cover'
    ? Math.max(box.w / source.width, box.h / source.height)
    : Math.min(box.w / source.width, box.h / source.height);
  if (fit === 'cover') {
    const sw = box.w / scale;
    const sh = box.h / scale;
    return { sx: (source.width - sw) / 2, sy: (source.height - sh) / 2, sw, sh, dx: box.x, dy: box.y, dw: box.w, dh: box.h };
  }
  const dw = source.width * scale;
  const dh = source.height * scale;
  return { sx: 0, sy: 0, sw: source.width, sh: source.height, dx: box.x + (box.w - dw) / 2, dy: box.y + (box.h - dh) / 2, dw, dh };
}

function pixels(rect: Rect, size: Size): { x: number; y: number; w: number; h: number } {
  return { x: rect.x * size.width, y: rect.y * size.height, w: rect.w * size.width, h: rect.h * size.height };
}

/** Light words on a dark box and dark words on a light one, so a text is readable on whatever colour was chosen. */
export function inkFor(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.4 ? '#101820' : '#ffffff';
}

/** Breaks a text into lines that fit the box's width; a word longer than the box is cut with an ellipsis. */
export function wrapText(ctx: Pick<CanvasRenderingContext2D, 'measureText'>, words: string, width: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of words.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width <= width || !line) { line = next; continue; }
    lines.push(line);
    line = word;
    if (lines.length === maxLines) break;
  }
  if (line && lines.length < maxLines) lines.push(line);
  return lines.map((l) => {
    if (ctx.measureText(l).width <= width) return l;
    let cut = l;
    while (cut.length > 1 && ctx.measureText(`${cut}…`).width > width) cut = cut.slice(0, -1);
    return `${cut}…`;
  });
}

function drawSource(ctx: CanvasRenderingContext2D, source: CanvasImageSource | null | undefined, layer: Layer, size: Size): void {
  if (!source) return;
  const from = sourceSize(source);
  if (!from) return;
  const at = fitInto(from, pixels(layer.rect, size), layer.fit ?? 'contain');
  ctx.drawImage(source, at.sx, at.sy, at.sw, at.sh, at.dx, at.dy, at.dw, at.dh);
}

function drawText(ctx: CanvasRenderingContext2D, layer: Layer, size: Size): void {
  const words = layer.text ?? '';
  if (!words) return;
  const box = pixels(layer.rect, size);
  const fontPx = Math.max(10, Math.round((layer.size ?? 0.08) * size.height));
  const pad = Math.round(fontPx * 0.4);
  ctx.save();
  ctx.font = `600 ${fontPx}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  const maxLines = Math.max(1, Math.floor((box.h - pad * 2) / (fontPx * 1.2)));
  const lines = wrapText(ctx, words, box.w - pad * 2, maxLines);
  const back = layer.color ?? '#101820';
  ctx.globalAlpha = 0.86;
  ctx.fillStyle = back;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  ctx.globalAlpha = 1;
  ctx.fillStyle = inkFor(back);
  ctx.textBaseline = 'top';
  const top = box.y + (box.h - lines.length * fontPx * 1.2) / 2;
  lines.forEach((line, i) => ctx.fillText(line, box.x + pad, top + i * fontPx * 1.2, box.w - pad * 2));
  ctx.restore();
}

/** Draws one picture of a scene. */
export function drawScene(ctx: CanvasRenderingContext2D, scene: Scene | undefined, sources: StudioSources, size: Size): void {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, size.width, size.height);
  if (!scene) return;
  for (const layer of scene.layers) {
    if (!layer.visible) continue;
    if (layer.kind === 'color') {
      const box = pixels(layer.rect, size);
      ctx.fillStyle = layer.color ?? '#101820';
      ctx.fillRect(box.x, box.y, box.w, box.h);
    } else if (layer.kind === 'text') drawText(ctx, layer, size);
    else if (layer.kind === 'screen') drawSource(ctx, sources.screen, layer, size);
    else if (layer.kind === 'camera') drawSource(ctx, sources.camera, layer, size);
    else drawSource(ctx, sources.images?.get(layer.id), layer, size);
  }
}

export interface Compositor { stop(): void; readonly running: boolean }

/** Draws the current scene again and again, at `fps` pictures a second, until stopped. */
export function startCompositor(canvas: HTMLCanvasElement, current: () => { scene: Scene | undefined; sources: StudioSources }, fps = 30, timers: { set: typeof setInterval; clear: typeof clearInterval } = { set: setInterval, clear: clearInterval }): Compositor {
  const ctx = canvas.getContext('2d');
  let running = Boolean(ctx);
  const draw = () => {
    if (!ctx) return;
    const { scene, sources } = current();
    drawScene(ctx, scene, sources, { width: canvas.width, height: canvas.height });
  };
  draw();
  const handle = running ? timers.set(draw, Math.round(1000 / Math.min(60, Math.max(1, fps)))) : null;
  return {
    stop() { if (handle !== null) timers.clear(handle); running = false; },
    get running() { return running; },
  };
}
