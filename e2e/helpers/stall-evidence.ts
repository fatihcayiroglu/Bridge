import type { Locator, Page } from '@playwright/test';

// Evidence only (WebKit, Quality Gate 52918745410 attempt 2): a click waited ten seconds with nothing more in its call log,
// once for a button that was never found and once for a tab that never became "stable". Both waits are polled by the
// page's own frames, so this asks what the page was doing then: does its script still answer, does it still draw frames,
// and where is the element. It clicks nothing, waits for nothing of the app and changes no assertion; the caller throws
// the same error afterwards. One bounded line in the job log, where the artifacts cannot be read.
type Answer<T> = T | 'no-answer' | 'error';

const within = <T>(work: Promise<T>, ms = 3000): Promise<Answer<T>> => Promise.race([
  work.catch((): 'error' => 'error'),
  new Promise<'no-answer'>((resolve) => { setTimeout(() => resolve('no-answer'), ms); }),
]);
const short = (text: string | null | undefined): string => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);

export async function stallEvidence(label: string, page: Page, target: Locator, around?: Locator): Promise<void> {
  const asked = Date.now();
  const answered = await within(page.evaluate(() => 1).then(() => Date.now() - asked));
  // Four frame gaps in milliseconds; a page that stopped drawing gives no answer.
  const frames = await within(page.evaluate(() => new Promise<number[]>((resolve) => {
    const at: number[] = [];
    const step = (now: number): void => {
      at.push(now);
      if (at.length < 5) requestAnimationFrame(step);
      else resolve(at.slice(1).map((value, index) => Math.round(value - at[index]!)));
    };
    requestAnimationFrame(step);
  })));
  const state = await within(page.evaluate(() => ({
    visibility: document.visibilityState,
    focused: document.hasFocus(),
    ready: document.readyState,
    window: [innerWidth, innerHeight, devicePixelRatio],
    running: document.getAnimations().filter((one) => one.playState === 'running').length,
    endless: document.getAnimations().filter((one) => one.playState === 'running' && one.effect?.getTiming().iterations === Infinity).length,
    nodes: document.getElementsByTagName('*').length,
  })));
  // Where each match is on three frames in a row: a box that keeps moving is what "not stable" means.
  const element = await within(target.evaluateAll((nodes) => Promise.all(nodes.slice(0, 3).map((node) => new Promise((resolve) => {
    const boxes: number[][] = [];
    const take = (): void => {
      const box = node.getBoundingClientRect();
      boxes.push([box.x, box.y, box.width, box.height].map((value) => Math.round(value * 10) / 10));
      if (boxes.length < 3) requestAnimationFrame(take);
      else {
        const style = getComputedStyle(node);
        resolve({
          boxes,
          shown: [style.display, style.visibility, style.opacity],
          disabled: (node as HTMLButtonElement).disabled === true,
          connected: node.isConnected,
          hit: (() => {
            const last = boxes[2]!;
            const top = document.elementFromPoint(last[0]! + last[2]! / 2, last[1]! + last[3]! / 2);
            return top === node ? 'self' : top && node.contains(top) ? 'inside' : top ? top.tagName.toLowerCase() + (top.className ? `.${String(top.className).split(' ')[0]}` : '') : 'none';
          })(),
        });
      }
    };
    requestAnimationFrame(take);
  })))));
  const near = around ? await within(around.evaluateAll((nodes) => nodes.slice(0, 8).map((node) => ({
    words: (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 40),
    disabled: (node as HTMLButtonElement).disabled === true,
  })))) : null;
  const count = await within(target.count());
  console.log(`STALL-EVIDENCE ${JSON.stringify({ version: 1, label: short(label), count, answered, frames, state, element, near })}`);
}
