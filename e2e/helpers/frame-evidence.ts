import type { Page } from '@playwright/test';

// Evidence only (WebKit, diag run 52960702022): "surfaces in tr" failed twice in six, once with the settings close button
// out of the window and once with words measured at half their opacity, as if a fade was frozen half way. Both fit a page
// that draws no frames for a while (an animation's clock moves with the frames). This measures, without waiting for the
// app or changing any assertion, how long the page takes to draw two frames after the window changed size, how far the
// animation clock lags the page clock, and which finite animations still run. One bounded line in the job log.
const within = <T>(work: Promise<T>, ms = 15_000): Promise<T | 'no-answer' | 'error'> => Promise.race([
  work.catch((): 'error' => 'error'),
  new Promise<'no-answer'>((resolve) => { setTimeout(() => resolve('no-answer'), ms); }),
]);

/** Milliseconds until the page has drawn two frames, as the test process sees it. */
export async function framesAfter(page: Page): Promise<number | string> {
  const asked = Date.now();
  const done = await within(page.evaluate(() => new Promise<void>((resolve) => { requestAnimationFrame(() => requestAnimationFrame(() => resolve())); })));
  return done === 'no-answer' || done === 'error' ? done : Date.now() - asked;
}

export async function clockState(page: Page): Promise<unknown> {
  return within(page.evaluate(() => {
    const now = performance.now();
    const clock = Number(document.timeline.currentTime ?? NaN);
    const running = document.getAnimations()
      .filter((one) => one.playState === 'running' && one.effect?.getTiming().iterations !== Infinity)
      .slice(0, 4)
      .map((one) => {
        const target = (one.effect as KeyframeEffect | null)?.target as Element | null;
        const name = (one as CSSAnimation).animationName ?? (one as CSSTransition).transitionProperty ?? one.constructor.name;
        return `${name}@${target ? `${target.tagName.toLowerCase()}.${(target.getAttribute('class') ?? '').split(' ')[0]}` : '?'} ${Math.round(Number(one.currentTime ?? -1))}ms`;
      });
    return { lag: Math.round(now - clock), running, visibility: document.visibilityState };
  }), 5000);
}

export function frameEvidence(label: string, sizes: Array<[string, number | string]>, clock: unknown): void {
  console.log(`FRAME-EVIDENCE ${JSON.stringify({ version: 1, label: label.slice(0, 80), sizes, clock })}`.slice(0, 1500));
}
