// electron/overlayModel.ts
//
// P8-05 — data rules of the voice overlay. Pure except for the two explicit
// settings file functions, so every rule is unit-tested without Electron.
//
// The overlay receives ONLY display names and three flags. Anything else the
// renderer sends (ids, tokens, extra fields) is dropped here.

import fs from 'fs';
import path from 'path';

export interface OverlayParticipant {
  name: string;
  speaking: boolean;
  muted: boolean;
  self: boolean;
}

export interface OverlayModel {
  participants: OverlayParticipant[];
}

export const MAX_PARTICIPANTS = 25;
export const MAX_NAME_LENGTH = 32;
/** A payload longer than this is not a voice room; it is rejected outright. */
export const MAX_INPUT_PARTICIPANTS = 500;
const MAX_RAW_NAME_UNITS = 256;

/** Control characters, bidi overrides and invisible marks that could disguise a name. */
const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

function cleanName(value: unknown): string {
  const raw = typeof value === 'string' ? value.slice(0, MAX_RAW_NAME_UNITS) : '';
  // Array.from splits by code point, so truncation never cuts a surrogate pair.
  const name = Array.from(raw.replace(UNSAFE_NAME_CHARS, '').trim()).slice(0, MAX_NAME_LENGTH).join('');
  return name || '?';
}

/** Returns a bounded copy with known fields only, or null for a malformed payload. */
export function sanitizeOverlayModel(input: unknown): OverlayModel | null {
  const list = (input as { participants?: unknown } | null | undefined)?.participants;
  if (!Array.isArray(list) || list.length > MAX_INPUT_PARTICIPANTS) return null;
  const participants: OverlayParticipant[] = [];
  for (const entry of list as unknown[]) {
    if (participants.length === MAX_PARTICIPANTS) break;
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const muted = item.muted === true;
    participants.push({
      name: cleanName(item.name),
      speaking: !muted && item.speaking === true,
      muted,
      self: item.self === true,
    });
  }
  return { participants };
}

/**
 * The opt-in is bound to the server it was given on: connecting the app to a
 * different server does not inherit it. Missing or malformed file = off.
 */
export function readOverlayOptInOrigin(file: string): string | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    const origin = (parsed as { enabledOrigin?: unknown } | null)?.enabledOrigin;
    return typeof origin === 'string' && origin ? origin : null;
  } catch {
    return null;
  }
}

export function writeOverlayOptInOrigin(file: string, enabledOrigin: string | null): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ enabledOrigin })}\n`, 'utf8');
  fs.renameSync(temp, file);
}
