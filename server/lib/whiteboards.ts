// server/lib/whiteboards.ts — whiteboards a channel keeps (D10-11-07).
//
// What people draw together in a voice channel (socket/handlers/activities/draw-together.ts) lasts as long as the
// session. A board is that drawing saved under a name: it can be listed, looked at, exported and opened again for
// drawing. A saved stroke keeps what it looks like and nothing about who drew it: tool, colour, size, opacity,
// points and text. The limits are those of a drawing session, so every session fits in a board and a board fits in
// a session.

export const BOARDS_PER_CHANNEL_MAX = 50;
export const TITLE_MAX = 80;
export const STROKES_MAX = 1000;
export const POINTS_PER_STROKE_MAX = 500;
export const POINTS_MAX = 50_000;
export const TEXT_MAX = 200;
export const COORDINATE_ABS_MAX = 1_000_000;
export const TOOLS = ['pen', 'eraser', 'line', 'rect', 'circle', 'fill', 'text'] as const;
export type Tool = (typeof TOOLS)[number];

export interface BoardPoint { x: number; y: number }
export interface BoardStroke { tool: Tool; color: string; size: number; opacity: number; points: BoardPoint[]; text?: string }

const COLOR = /^#[0-9a-fA-F]{3,8}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** The title of a board, trimmed; null when it cannot be one. */
export function titleOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const title = raw.trim();
  return title && title.length <= TITLE_MAX && !CONTROL.test(title) && !title.includes('\n') ? title : null;
}

function pointOf(raw: unknown): BoardPoint | null {
  if (!raw || typeof raw !== 'object') return null;
  const { x, y } = raw as { x?: unknown; y?: unknown };
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (Math.abs(x) > COORDINATE_ABS_MAX || Math.abs(y) > COORDINATE_ABS_MAX) return null;
  return { x, y };
}

/** One stroke as a board keeps it, or null: only what it looks like, never who drew it. */
export function strokeOf(raw: unknown): BoardStroke | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!(TOOLS as readonly unknown[]).includes(o.tool)) return null;
  if (typeof o.color !== 'string' || o.color.length > 9 || !COLOR.test(o.color)) return null;
  if (typeof o.size !== 'number' || !Number.isFinite(o.size) || o.size < 1 || o.size > 100) return null;
  const opacity = o.opacity === undefined ? 1 : o.opacity;
  if (typeof opacity !== 'number' || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) return null;
  if (!Array.isArray(o.points) || o.points.length === 0 || o.points.length > POINTS_PER_STROKE_MAX) return null;
  const points: BoardPoint[] = [];
  for (const p of o.points) {
    const point = pointOf(p);
    if (!point) return null;
    points.push(point);
  }
  const stroke: BoardStroke = { tool: o.tool as Tool, color: o.color, size: o.size, opacity, points };
  if (o.text !== undefined) {
    if (typeof o.text !== 'string' || o.text.length > TEXT_MAX || CONTROL.test(o.text)) return null;
    if (o.text) stroke.text = o.text;
  }
  return stroke;
}

/** Every stroke of a board, checked, within the limits of a session; null when one of them cannot be kept. */
export function strokesOf(raw: unknown): BoardStroke[] | null {
  if (!Array.isArray(raw) || raw.length > STROKES_MAX) return null;
  const strokes: BoardStroke[] = [];
  let points = 0;
  for (const one of raw) {
    const stroke = strokeOf(one);
    if (!stroke) return null;
    points += stroke.points.length;
    if (points > POINTS_MAX) return null;
    strokes.push(stroke);
  }
  return strokes;
}

/** A drawing as SVG, for export. Every value is checked by strokeOf first; text is escaped. */
export function svgOf(strokes: readonly BoardStroke[], title: string): string {
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of strokes) for (const p of s.points) {
    minX = Math.min(minX, p.x - s.size); minY = Math.min(minY, p.y - s.size);
    maxX = Math.max(maxX, p.x + s.size); maxY = Math.max(maxY, p.y + s.size);
  }
  if (!Number.isFinite(minX)) { minX = 0; minY = 0; maxX = 1; maxY = 1; }
  const parts: string[] = [];
  for (const s of strokes) {
    const color = s.tool === 'eraser' ? '#ffffff' : s.color;
    const common = `stroke="${color}" stroke-width="${s.size}" stroke-opacity="${s.opacity}" stroke-linecap="round" stroke-linejoin="round"`;
    const [a, b] = [s.points[0]!, s.points[s.points.length - 1]!];
    if (s.tool === 'text' && s.text) {
      parts.push(`<text x="${a.x}" y="${a.y}" fill="${color}" fill-opacity="${s.opacity}" font-size="${Math.max(12, s.size * 4)}" font-family="sans-serif">${escape(s.text)}</text>`);
    } else if (s.tool === 'line' && s.points.length >= 2) {
      parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" ${common}/>`);
    } else if (s.tool === 'rect' && s.points.length >= 2) {
      parts.push(`<rect x="${Math.min(a.x, b.x)}" y="${Math.min(a.y, b.y)}" width="${Math.abs(b.x - a.x)}" height="${Math.abs(b.y - a.y)}" fill="none" ${common}/>`);
    } else if (s.tool === 'circle' && s.points.length >= 2) {
      // As the drawing page draws it: the ellipse inside the box from the first point to the last.
      parts.push(`<ellipse cx="${(a.x + b.x) / 2}" cy="${(a.y + b.y) / 2}" rx="${Math.abs(b.x - a.x) / 2}" ry="${Math.abs(b.y - a.y) / 2}" fill="none" ${common}/>`);
    } else if (s.tool === 'pen' || s.tool === 'eraser') {
      parts.push(`<polyline points="${s.points.map((p) => `${p.x},${p.y}`).join(' ')}" fill="none" ${common}/>`);
    }
  }
  const [w, h] = [maxX - minX, maxY - minY];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${minY} ${w} ${h}" width="${Math.ceil(w)}" height="${Math.ceil(h)}">`
    + `<title>${escape(title)}</title><rect x="${minX}" y="${minY}" width="${w}" height="${h}" fill="#ffffff"/>${parts.join('')}</svg>`;
}
