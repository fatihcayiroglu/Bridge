// server/lib/handoff.ts — Bridge Continuity (D10-17): carry what one is doing to another of one's own devices.
//
// A device offers something to another session of the same account: a conversation with its draft, a message with its
// file, a link, the voice or video call it is in, a game, or (only when the person switched it on) the text of its
// clipboard. The other device shows who offers what and does nothing until the person there accepts it.
//
// Rules (D10-17-11…13):
//   · Only between open sessions of the same account; a session that ends meanwhile takes its offers with it.
//   · An offer is good for one minute and once: accepting removes it in the same statement that reads it.
//   · What the offer carries is never logged and is not in the notice the other device gets; it is read only by accepting.
//   · Nothing is handed over that the receiving device could not open itself: a call is joined anew through the SFU's
//     own checks, a conversation or a message is opened through the usual permission checks.
//   · Clipboard text goes only when the account allows it (off by default) and never more than 4,000 characters.

export const HANDOFF_KINDS = ['conversation', 'message', 'link', 'call', 'game', 'clipboard'] as const;
export type HandoffKind = (typeof HANDOFF_KINDS)[number];
export const HANDOFF_TTL_MS = 60_000;
export const PENDING_MAX = 5;
export const CLIPBOARD_MAX = 4000;
export const DRAFT_MAX = 2000;

export class HandoffError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code); }
}

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const isKind = (v: unknown): v is HandoffKind => typeof v === 'string' && (HANDOFF_KINDS as readonly string[]).includes(v);

function id(v: unknown, field: string, optional = false): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (optional) return undefined;
    throw new HandoffError('INVALID_HANDOFF');
  }
  if (typeof v !== 'string' || !ID.test(v)) throw new HandoffError('INVALID_HANDOFF');
  void field;
  return v;
}

function text(v: unknown, max: number): string {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string') throw new HandoffError('INVALID_HANDOFF');
  const clean = v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (clean.length > max) throw new HandoffError('HANDOFF_TOO_LONG');
  return clean;
}

export type HandoffPayload =
  | { kind: 'conversation'; place: 'channel'; serverId: string; channelId: string; draft: string }
  | { kind: 'conversation'; place: 'dm'; userId: string; draft: string }
  | { kind: 'conversation'; place: 'gdm'; groupId: string; draft: string }
  | { kind: 'message'; serverId?: string; channelId: string; messageId: string }
  | { kind: 'link'; url: string }
  | { kind: 'call'; serverId: string; channelId: string; camera: boolean }
  | { kind: 'game'; serverId?: string; channelId: string; activity: string }
  | { kind: 'clipboard'; text: string };

/** What may be handed over, made plain; anything else is refused. */
export function normalizePayload(kind: unknown, input: unknown): HandoffPayload {
  if (!isKind(kind)) throw new HandoffError('INVALID_HANDOFF');
  const v = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : null;
  if (!v) throw new HandoffError('INVALID_HANDOFF');
  switch (kind) {
    case 'conversation': {
      const draft = text(v.draft, DRAFT_MAX);
      if (v.place === 'channel') return { kind, place: 'channel', serverId: id(v.serverId, 'serverId')!, channelId: id(v.channelId, 'channelId')!, draft };
      if (v.place === 'dm') return { kind, place: 'dm', userId: id(v.userId, 'userId')!, draft };
      if (v.place === 'gdm') return { kind, place: 'gdm', groupId: id(v.groupId, 'groupId')!, draft };
      throw new HandoffError('INVALID_HANDOFF');
    }
    case 'message': {
      const serverId = id(v.serverId, 'serverId', true);
      return { kind, ...(serverId ? { serverId } : {}), channelId: id(v.channelId, 'channelId')!, messageId: id(v.messageId, 'messageId')! };
    }
    case 'link': {
      const raw = text(v.url, 2000).trim();
      let url: URL;
      try { url = new URL(raw); } catch { throw new HandoffError('INVALID_LINK'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new HandoffError('INVALID_LINK');
      return { kind, url: url.toString() };
    }
    case 'call':
      return { kind, serverId: id(v.serverId, 'serverId')!, channelId: id(v.channelId, 'channelId')!, camera: v.camera === true };
    case 'game': {
      const serverId = id(v.serverId, 'serverId', true);
      const activity = text(v.activity, 64).trim();
      if (!/^[a-z0-9-]{1,64}$/.test(activity)) throw new HandoffError('INVALID_HANDOFF');
      return { kind, ...(serverId ? { serverId } : {}), channelId: id(v.channelId, 'channelId')!, activity };
    }
    default: {
      const clip = text(v.text, CLIPBOARD_MAX);
      if (!clip.trim()) throw new HandoffError('INVALID_HANDOFF');
      return { kind: 'clipboard', text: clip };
    }
  }
}

/** What the other device is told before it accepts: the kind and the device, never the words, the draft or the link. */
export function noticeOf(payload: HandoffPayload): Record<string, unknown> {
  switch (payload.kind) {
    case 'conversation': return { place: payload.place, hasDraft: payload.draft.length > 0 };
    case 'call': return { camera: payload.camera };
    case 'game': return { activity: payload.activity };
    default: return {};
  }
}

export interface ContinuitySettings { clipboard: boolean }
export function continuityOf(v: unknown): ContinuitySettings {
  return { clipboard: !!v && typeof v === 'object' && (v as { clipboard?: unknown }).clipboard === true };
}
