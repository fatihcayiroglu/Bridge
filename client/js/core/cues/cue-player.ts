// client/js/core/cues/cue-player.ts
//
// Plays, shows and says the cues of this window. What a cue does is decided by
// cue-policy.ts; this file only does it. One player for the whole page.
//
// Browsers let a page make sound only after the person has touched it; until
// then a cue that should sound is still shown and said, and the sound is not
// saved up for later.

import { CueGate, loadCuePrefs, silencedFor, type CueOutcome, type CuePrefs, type CueSituation } from './cue-policy.ts';
import { loadPriority, recordHeld, type Held, type HeldKind } from '../wellbeing/wellbeing-store.ts';
import { cueScore, playScore, scoreLength, type AudioContextLike, type CueKind } from './cue-tones.ts';
import { loadNotificationDevicePolicy, type NotificationDevicePolicy } from '../notifications/notification-device-policy.ts';

/** A ring stops by itself after this long, as the server gives up on an unanswered call. */
export const RING_MAX_MS = 32_000;
/** The line on the screen stays this long. */
export const SHOW_MS = 4_000;

type ContextFactory = () => AudioContextLike | null;

function browserContext(): AudioContextLike | null {
  const Ctor = (globalThis as { AudioContext?: new () => AudioContextLike; webkitAudioContext?: new () => AudioContextLike })
    .AudioContext ?? (globalThis as { webkitAudioContext?: new () => AudioContextLike }).webkitAudioContext;
  if (!Ctor) return null;
  try { return new Ctor(); } catch { return null; }
}

export interface CuePlayerDeps {
  context?: ContextFactory;
  prefs?: () => CuePrefs;
  device?: () => NotificationDevicePolicy;
  now?: () => number;
  doc?: Document;
  vibrate?: (pattern: number[]) => void;
  /** Priority contacts of this device (wellbeing-store.ts). */
  priority?: () => ReadonlySet<string>;
  /** Keeps what was held back during a quiet time, for the summary afterwards (wellbeing-store.ts). */
  hold?: (held: Held) => void;
}

export class CuePlayer {
  private ctx: AudioContextLike | null = null;
  private readonly gate = new CueGate();
  private ring: { id: string; stopNow: () => void; timer: ReturnType<typeof setTimeout>; loop: ReturnType<typeof setInterval> } | null = null;
  private lineTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly deps: Required<Omit<CuePlayerDeps, 'doc' | 'vibrate'>> & Pick<CuePlayerDeps, 'doc' | 'vibrate'>;

  constructor(deps: CuePlayerDeps = {}) {
    this.deps = {
      context: deps.context ?? browserContext,
      prefs: deps.prefs ?? (() => loadCuePrefs()),
      device: deps.device ?? (() => loadNotificationDevicePolicy()),
      now: deps.now ?? (() => Date.now()),
      priority: deps.priority ?? (() => new Set(loadPriority())),
      hold: deps.hold ?? recordHeld,
      doc: deps.doc ?? (typeof document === 'undefined' ? undefined : document),
      vibrate: deps.vibrate ?? (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function'
        ? (pattern: number[]) => { try { navigator.vibrate(pattern); } catch { /* not allowed now */ } }
        : undefined),
    };
  }

  /** The person touched the page: from now on sound is allowed. */
  unlock(): void {
    if (!this.ctx || this.ctx.state === 'closed') this.ctx = this.deps.context();
    if (this.ctx?.state === 'suspended') void this.ctx.resume?.().catch(() => {});
  }

  private audio(): AudioContextLike | null {
    if (!this.ctx) return null;
    if (this.ctx.state === 'suspended') void this.ctx.resume?.().catch(() => {});
    return this.ctx.state === 'closed' ? null : this.ctx;
  }

  /** One cue. `text` is what is shown and said; it never holds what somebody wrote. */
  cue(situation: CueSituation, text: string): CueOutcome {
    const prefs = this.deps.prefs();
    const now = this.deps.now();
    const device = this.deps.device();
    const priority = this.deps.priority();
    const outcome = this.gate.decide(situation, prefs, device, now, new Date(now), priority);
    const worthKeeping = situation.kind === 'mention' || (situation.kind === 'message' && !situation.inChannel);
    if (worthKeeping && !situation.seen && silencedFor(device, situation.from, priority, new Date(now))) {
      this.deps.hold({ kind: situation.kind as HeldKind, name: situation.who ?? '', at: now });
    }
    if (outcome.sound) {
      const ctx = this.audio();
      if (ctx) playScore(ctx, cueScore(situation.kind), prefs.volume);
    }
    if (outcome.vibrate) this.deps.vibrate?.(situation.kind === 'call' ? [300, 200, 300] : [80]);
    if (outcome.show || outcome.announce) this.line(text, situation.kind, outcome);
    return outcome;
  }

  /** A call rings until `stopRing(id)`, or for at most RING_MAX_MS. The same call twice rings once. */
  startRing(id: string, text: string, opts: { shown?: boolean; from?: string; who?: string } = {}): CueOutcome {
    if (this.ring?.id === id) return { sound: true, show: false, announce: false, vibrate: false };
    this.stopRing();
    const prefs = this.deps.prefs();
    const now = this.deps.now();
    const device = this.deps.device();
    const priority = this.deps.priority();
    const decided = this.gate.decide({ kind: 'call', from: opts.from }, prefs, device, now, new Date(now), priority);
    if (silencedFor(device, opts.from, priority, new Date(now))) this.deps.hold({ kind: 'call', name: opts.who ?? '', at: now });
    // The call panel already shows who calls; only the screen reader still needs telling.
    const outcome = opts.shown ? { ...decided, show: false } : decided;
    if (outcome.show || outcome.announce) this.line(text, 'call', outcome);
    if (outcome.vibrate) this.deps.vibrate?.([300, 200, 300]);
    if (!outcome.sound) return outcome;
    const ctx = this.audio();
    if (!ctx) return outcome;
    const score = cueScore('call');
    let stopPass = playScore(ctx, score, prefs.volume);
    const every = Math.max(scoreLength(score), score.repeatAfter ?? 2) * 1000;
    const loop = setInterval(() => {
      // Settings may change while a call is ringing. Re-evaluate the same
      // priority-contact, DND and quiet-hours policy used for its first ring.
      const again = this.deps.prefs();
      // Ring repeats must not consume CueGate's shared notification burst budget.
      // A call only needs its live sound setting and attention policy rechecked.
      const allowed = again.sound.call && again.volume > 0
        && !silencedFor(this.deps.device(), opts.from, this.deps.priority(), new Date(this.deps.now()));
      if (!allowed) {
        stopPass(); // also cancel notes still scheduled by the previous pass
        return;
      }
      // The browser can close an AudioContext (for example after a device change).
      // Reuse the current context after the next user gesture unlocks a fresh one.
      const liveCtx = this.audio();
      if (!liveCtx) {
        stopPass();
        return;
      }
      stopPass = playScore(liveCtx, score, again.volume);
    }, every);
    const timer = setTimeout(() => this.stopRing(id), RING_MAX_MS);
    this.ring = { id, timer, loop, stopNow: () => stopPass() };
    return outcome;
  }

  /** Stops the ring; with an id, only that call's. */
  stopRing(id?: string): void {
    if (!this.ring || (id !== undefined && id !== '' && this.ring.id !== id)) return;
    clearInterval(this.ring.loop);
    clearTimeout(this.ring.timer);
    this.ring.stopNow();
    this.ring = null;
  }

  get ringing(): string | null { return this.ring?.id ?? null; }

  /** Plays a cue as a sample in the settings, whatever the rules say. */
  sample(kind: CueKind, volume: number): void {
    this.unlock();
    const ctx = this.audio();
    if (ctx) playScore(ctx, { notes: cueScore(kind).notes.filter(n => n.at < 0.7) }, volume);
  }

  private line(text: string, kind: CueKind, outcome: CueOutcome): void {
    const doc = this.deps.doc;
    if (!doc?.body || !text) return;
    // Two parts: one people see, one screen readers hear. A person who has the
    // visible line off still hears it said, and the other way round.
    let shown = doc.getElementById('bridge-cue-line');
    if (!shown) {
      shown = doc.createElement('div');
      shown.id = 'bridge-cue-line';
      shown.className = 'bridge-cue-line';
      shown.setAttribute('aria-hidden', 'true');
      doc.body.appendChild(shown);
    }
    let said = doc.getElementById('bridge-cue-said');
    if (!said) {
      said = doc.createElement('div');
      said.id = 'bridge-cue-said';
      said.className = 'sr-only';
      said.setAttribute('role', 'status');
      said.setAttribute('aria-live', 'polite');
      said.setAttribute('aria-atomic', 'true');
      doc.body.appendChild(said);
    }
    if (outcome.show) {
      shown.textContent = text;
      shown.dataset.kind = kind;
      shown.hidden = false;
    } else {
      // A previous visible cue must not linger when this cue is spoken only.
      shown.hidden = true;
      shown.textContent = '';
      delete shown.dataset.kind;
    }
    if (outcome.announce) {
      // A call is said at once; the rest waits until the screen reader is quiet.
      said.setAttribute('aria-live', kind === 'call' ? 'assertive' : 'polite');
      said.textContent = '';
      said.textContent = text;
    } else {
      // Do not leave old announcement text exposed when the new cue is visual only.
      said.textContent = '';
    }
    if (this.lineTimer) clearTimeout(this.lineTimer);
    this.lineTimer = setTimeout(() => {
      if (shown) { shown.hidden = true; shown.textContent = ''; }
      this.lineTimer = null;
    }, SHOW_MS);
  }
}
