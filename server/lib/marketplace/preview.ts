// server/lib/marketplace/preview.ts — what a package looks like, out of the bytes that were signed and let through; nothing is made up.
// Of a theme the colours it names, of a template its symbol and channels. A plugin and a game have nothing to be seen.

import type { Kind } from './package';

export type Preview =
  | { look: { theme?: string; accent?: string; colors?: Record<string, string> } }
  | { icon: string; channels: Array<{ name: string; type: string }>; count: number };

const MOST = 6;

export function previewOf(kind: Kind, bytes: string | null | undefined): Preview | null {
  if (!bytes) return null;
  let content: Record<string, unknown>;
  try { content = (JSON.parse(bytes) as { content: Record<string, unknown> }).content ?? {}; } catch { return null; }
  if (kind === 'theme') {
    const { theme, accent, colors } = (content.look ?? {}) as { theme?: string; accent?: string; colors?: Record<string, string> };
    return { look: { theme, accent, colors } };
  }
  if (kind !== 'template' || !Array.isArray(content.categories)) return null;
  const channels = (content.categories as Array<{ channels?: Array<{ name: string; type: string }> }>).flatMap((one) => one.channels ?? []);
  return { icon: String(content.icon ?? ''), channels: channels.slice(0, MOST).map(({ name, type }) => ({ name, type })), count: channels.length };
}
