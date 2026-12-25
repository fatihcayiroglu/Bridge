// A question over a window that holds the focus itself (marketplace, administration panel) can be answered with the keyboard.
import { afterEach, expect, it } from 'vitest';
import { focusTrap } from '../js/core/a11y/focusTrap.ts';
import { closeProductDialog, confirmProductAction, promptProductText } from '../js/core/product-dialog.ts';

let below: ReturnType<typeof focusTrap> | null = null;
function openWindow(): HTMLButtonElement {
  document.body.innerHTML = '<div id="w" tabindex="-1"><button id="a">a</button><button id="b">b</button></div>';
  below = focusTrap(document.getElementById('w')!);
  const opener = document.getElementById('b') as HTMLButtonElement;
  opener.focus();
  return opener;
}
afterEach(() => { closeProductDialog(); below?.destroy(); below = null; document.body.innerHTML = ''; });
const tab = (): void => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })); };

it('keeps the focus in the question, then gives it back to the window', async () => {
  const opener = openWindow();
  const answer = confirmProductAction({ message: 'Kurulsun mu?', confirmLabel: 'Kur' });
  await Promise.resolve();
  expect(document.activeElement?.getAttribute('data-product-dialog-action')).toBe('cancel');
  const confirm = document.querySelector<HTMLButtonElement>('[data-product-dialog-action="confirm"]')!;
  confirm.focus();
  expect(document.activeElement).toBe(confirm);
  tab();
  expect(document.activeElement?.getAttribute('data-product-dialog-action')).toBe('cancel');
  opener.focus(); // the window below may not take it back
  expect(document.querySelector('[role="dialog"]')!.contains(document.activeElement)).toBe(true);
  confirm.click();
  expect(await answer).toBe(true);
  await Promise.resolve();
  expect(document.activeElement).toBe(opener);
});

it('lets somebody write into the question', async () => {
  openWindow();
  const answer = promptProductText({ message: 'Neden?', initialValue: 'eski' });
  await Promise.resolve();
  const input = document.activeElement as HTMLInputElement;
  expect([input.tagName, input.selectionStart, input.selectionEnd]).toEqual(['INPUT', 0, 4]);
  input.value = 'yeni';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  expect(await answer).toBe('yeni');
});
