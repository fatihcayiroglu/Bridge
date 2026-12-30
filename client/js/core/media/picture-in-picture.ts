// D12-05-12 — picture-in-picture where the browser supports it.
//
// A video of a call (a shared screen, a camera, the other side of a direct call) can be put in the browser's own
// floating window, which stays above other windows while a person works elsewhere. The video is the same element
// and the same stream: nothing is copied, recorded or sent anywhere. Sound is not in that window, because Bridge
// plays a call's sound from its own audio element (VoicePanel.svelte); it keeps playing as before.
//
// Where the browser has no picture-in-picture (Firefox's own is a menu of the browser, not an API; some phones have
// none), or a video forbids it, the control is not shown at all, instead of a button that does nothing.

type PipVideo = HTMLVideoElement & {
  requestPictureInPicture?: () => Promise<unknown>;
  disablePictureInPicture?: boolean;
};
type PipDocument = Document & {
  pictureInPictureEnabled?: boolean;
  pictureInPictureElement?: Element | null;
  exitPictureInPicture?: () => Promise<void>;
};

/** Whether this browser offers picture-in-picture at all. */
export function pictureInPictureAvailable(doc: Document = document): boolean {
  const d = doc as PipDocument;
  return d.pictureInPictureEnabled === true && typeof d.exitPictureInPicture === 'function';
}

/** Whether this video can be put in its own window now: the browser offers it, the video allows it and shows a picture. */
export function canPictureInPicture(video: HTMLVideoElement | null | undefined, doc: Document = document): boolean {
  if (!video || !pictureInPictureAvailable(doc)) return false;
  const v = video as PipVideo;
  if (v.disablePictureInPicture === true || typeof v.requestPictureInPicture !== 'function') return false;
  const stream = v.srcObject as MediaStream | null;
  if (stream && typeof stream.getVideoTracks === 'function') return stream.getVideoTracks().some((track) => track.readyState !== 'ended');
  return Boolean(v.currentSrc || v.src);
}

export function isInPictureInPicture(video: HTMLVideoElement | null | undefined, doc: Document = document): boolean {
  return Boolean(video) && (doc as PipDocument).pictureInPictureElement === video;
}

export type PipResult = 'opened' | 'closed' | 'unavailable' | 'refused';

/**
 * Puts the video in its own window, or takes it back when it is there. A browser asks for a click to open one, so
 * this is called from a button's click; a refusal (no click, a hidden page, a video without a picture yet) is
 * reported, not thrown.
 */
export async function togglePictureInPicture(video: HTMLVideoElement | null | undefined, doc: Document = document): Promise<PipResult> {
  const d = doc as PipDocument;
  if (video && isInPictureInPicture(video, doc)) {
    try { await d.exitPictureInPicture?.(); return 'closed'; } catch { return 'refused'; }
  }
  if (!video || !canPictureInPicture(video, doc)) return 'unavailable';
  try {
    await (video as PipVideo).requestPictureInPicture!();
    return 'opened';
  } catch {
    return 'refused';
  }
}

/** Takes the window back when the video it shows goes away (the call ends, the share stops). */
export async function closePictureInPictureOf(video: HTMLVideoElement | null | undefined, doc: Document = document): Promise<void> {
  if (!video || !isInPictureInPicture(video, doc)) return;
  try { await (doc as PipDocument).exitPictureInPicture?.(); } catch { /* Already closed by the browser. */ }
}

/** Calls back whenever this video enters or leaves its own window, so a button can show which it is. */
export function watchPictureInPicture(video: HTMLVideoElement, onChange: (inside: boolean) => void): () => void {
  const enter = () => onChange(true);
  const leave = () => onChange(false);
  video.addEventListener('enterpictureinpicture', enter);
  video.addEventListener('leavepictureinpicture', leave);
  return () => {
    video.removeEventListener('enterpictureinpicture', enter);
    video.removeEventListener('leavepictureinpicture', leave);
  };
}
