// D12-05-12 picture-in-picture (js/core/media/picture-in-picture.ts) and D13-03-12 finding someone in a call
// (js/core/voice/participant-search.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canPictureInPicture,
  closePictureInPictureOf,
  isInPictureInPicture,
  pictureInPictureAvailable,
  togglePictureInPicture,
  watchPictureInPicture,
} from '../js/core/media/picture-in-picture';
import { foldName, participantMatches } from '../js/core/voice/participant-search';

describe('finding someone in a call', () => {
  it('matches every word in any order, without case or accents', () => {
    expect(participantMatches('Ayşe Yılmaz', 'ayse yil')).toBe(true);
    expect(participantMatches('Ayşe Yılmaz', 'YILMAZ')).toBe(true);
    expect(participantMatches('İlker Şahin', 'ilker sahin')).toBe(true);
    expect(participantMatches('José Álvarez', 'alv jose')).toBe(true);
    expect(participantMatches('Søren Æbelø', 'soren aebelo')).toBe(true);
    expect(participantMatches('Ayşe Yılmaz', 'ayse kaya')).toBe(false);
    expect(participantMatches('Ayşe', '')).toBe(true);
    expect(participantMatches('Ayşe', '   ')).toBe(true);
    expect(participantMatches(undefined, 'a')).toBe(false);
    expect(participantMatches('Ayşe', null)).toBe(true);
  });

  it('folds a name to one form', () => {
    expect(foldName('  Straße   Łódź ')).toBe('strasse lodz');
    expect(foldName('Đorđe Œuvre')).toBe('dorde oeuvre');
  });
});

type FakeDoc = Document & { pictureInPictureEnabled?: boolean; pictureInPictureElement?: Element | null; exitPictureInPicture?: () => Promise<void> };

function pipDocument(enabled = true): FakeDoc {
  const doc = document as FakeDoc;
  Object.defineProperty(doc, 'pictureInPictureEnabled', { configurable: true, value: enabled });
  Object.defineProperty(doc, 'pictureInPictureElement', { configurable: true, writable: true, value: null });
  Object.defineProperty(doc, 'exitPictureInPicture', {
    configurable: true,
    value: vi.fn(async () => {
      const inside = doc.pictureInPictureElement;
      doc.pictureInPictureElement = null;
      inside?.dispatchEvent(new Event('leavepictureinpicture'));
    }),
  });
  return doc;
}

function video(opts: { tracks?: Array<{ readyState: string }>; src?: string; refuse?: boolean; disabled?: boolean } = {}): HTMLVideoElement {
  const v = document.createElement('video');
  if (opts.tracks) Object.defineProperty(v, 'srcObject', { configurable: true, value: { getVideoTracks: () => opts.tracks } });
  if (opts.src) Object.defineProperty(v, 'currentSrc', { configurable: true, value: opts.src });
  if (opts.disabled) Object.defineProperty(v, 'disablePictureInPicture', { configurable: true, value: true });
  Object.defineProperty(v, 'requestPictureInPicture', {
    configurable: true,
    value: vi.fn(async () => {
      if (opts.refuse) throw new DOMException('needs a click', 'NotAllowedError');
      (document as FakeDoc).pictureInPictureElement = v;
      v.dispatchEvent(new Event('enterpictureinpicture'));
      return {};
    }),
  });
  return v;
}

afterEach(() => {
  for (const name of ['pictureInPictureEnabled', 'pictureInPictureElement', 'exitPictureInPicture']) {
    delete (document as unknown as Record<string, unknown>)[name];
  }
});

describe('picture-in-picture', () => {
  it('is offered only where the browser has it', () => {
    expect(pictureInPictureAvailable()).toBe(false);
    expect(canPictureInPicture(video({ tracks: [{ readyState: 'live' }] }))).toBe(false);
    pipDocument(false);
    expect(pictureInPictureAvailable()).toBe(false);
    pipDocument(true);
    expect(pictureInPictureAvailable()).toBe(true);
  });

  it('needs a video that shows a picture and allows it', () => {
    pipDocument();
    expect(canPictureInPicture(null)).toBe(false);
    expect(canPictureInPicture(video({ tracks: [{ readyState: 'live' }] }))).toBe(true);
    expect(canPictureInPicture(video({ tracks: [{ readyState: 'ended' }] }))).toBe(false);
    expect(canPictureInPicture(video({ tracks: [] }))).toBe(false);
    expect(canPictureInPicture(video({ src: 'blob:x' }))).toBe(true);
    expect(canPictureInPicture(video({}))).toBe(false);
    expect(canPictureInPicture(video({ tracks: [{ readyState: 'live' }], disabled: true }))).toBe(false);
    const bare = document.createElement('video');
    expect(canPictureInPicture(bare)).toBe(false);
  });

  it('opens and closes the window of the same video, and says when it changes', async () => {
    pipDocument();
    const v = video({ tracks: [{ readyState: 'live' }] });
    const seen: boolean[] = [];
    const stop = watchPictureInPicture(v, (inside) => seen.push(inside));
    expect(await togglePictureInPicture(v)).toBe('opened');
    expect(isInPictureInPicture(v)).toBe(true);
    expect(await togglePictureInPicture(v)).toBe('closed');
    expect(isInPictureInPicture(v)).toBe(false);
    expect(seen).toEqual([true, false]);
    stop();
    await togglePictureInPicture(v);
    expect(seen).toEqual([true, false]);
    await closePictureInPictureOf(v);
    expect(isInPictureInPicture(v)).toBe(false);
  });

  it('reports a refusal and a missing video instead of throwing', async () => {
    pipDocument();
    expect(await togglePictureInPicture(video({ tracks: [{ readyState: 'live' }], refuse: true }))).toBe('refused');
    expect(await togglePictureInPicture(null)).toBe('unavailable');
    expect(await togglePictureInPicture(video({ tracks: [] }))).toBe('unavailable');
    const doc = pipDocument();
    const v = video({ tracks: [{ readyState: 'live' }] });
    await togglePictureInPicture(v);
    Object.defineProperty(doc, 'exitPictureInPicture', { configurable: true, value: vi.fn(async () => { throw new Error('gone'); }) });
    expect(await togglePictureInPicture(v)).toBe('refused');
    await expect(closePictureInPictureOf(v)).resolves.toBeUndefined();
    await expect(closePictureInPictureOf(null)).resolves.toBeUndefined();
  });
});
