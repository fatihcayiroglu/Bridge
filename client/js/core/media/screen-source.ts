// D10-18-02 — what a screen share sends.
//
// A share normally asks the browser for a screen, a window or a tab (getDisplayMedia). Bridge Studio composes its
// own picture instead (scenes, overlays, its own sound mix) and hands that one stream here for the next share only;
// both call engines (webrtc.ts and webrtc-sfu.ts) take it the same way they take the browser's capture, so a share
// from Studio is published, shown and stopped like any other. The browser's own permission prompt still guards every
// screen Studio captures: Studio asks for it itself, before anything is handed here.

let offered: MediaStream | null = null;

/** Hands a stream to the next share. A stream that has ended is never used; it is dropped instead. */
export function offerNextShare(stream: MediaStream | null): void {
  offered = stream;
}

/** Whether the next share will send what was offered (Studio's program) rather than ask the browser. */
export function nextShareIsOffered(): boolean {
  return Boolean(offered && offered.getVideoTracks().some((track) => track.readyState !== 'ended'));
}

/**
 * What a share sends: the stream offered for it, once, or the browser's capture. The offer is used up either way,
 * so a later share asks the browser again unless Studio offers again.
 */
export async function acquireScreen(constraints: DisplayMediaStreamOptions): Promise<MediaStream> {
  const stream = offered;
  offered = null;
  if (stream && stream.getVideoTracks().some((track) => track.readyState !== 'ended')) {
    // Without sound asked for, the program's sound is not sent either: the share keeps its own choice.
    if (!constraints.audio) return new MediaStream(stream.getVideoTracks());
    return stream;
  }
  return navigator.mediaDevices.getDisplayMedia(constraints);
}
