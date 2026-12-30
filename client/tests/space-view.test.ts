// client/tests/space-view.test.ts — what a space hides and how much motion it allows come back before the first paint (D10-16).
import { describe, it, expect, beforeEach } from 'vitest';
import { applySpaceView, saveSpaceView, VIEW_KEY } from '../js/core/spaces/space-view.ts';
import { appTarget } from '../js/core/spaces/space-target.ts';

const root = document.documentElement;
beforeEach(() => { localStorage.clear(); delete root.dataset.perf; delete root.dataset.spaceOff; });

describe('space view', () => {
  it('is written by the space and put back on start', () => {
    appTarget.performance('saver');
    appTarget.modules(['pins', 'pages']);
    expect(JSON.parse(localStorage.getItem(VIEW_KEY)!)).toEqual({ perf: 'saver', off: ['pins', 'pages'] });
    delete root.dataset.perf; delete root.dataset.spaceOff;
    applySpaceView();
    expect([root.dataset.perf, root.dataset.spaceOff]).toEqual(['saver', 'pins pages']);
    appTarget.modules([]);
    appTarget.performance(null);
    expect(localStorage.getItem(VIEW_KEY)).toBeNull();
  });

  it('takes nothing that is not a plain word', () => {
    localStorage.setItem(VIEW_KEY, JSON.stringify({ perf: 'x" onload="y', off: ['pins', '<b>', 3] }));
    applySpaceView();
    expect(root.dataset.perf).toBeUndefined();
    expect(root.dataset.spaceOff).toBe('pins');
    delete root.dataset.spaceOff;
    for (const bad of ['{x', 'null', '[]', JSON.stringify({ off: 'pins' })]) {
      localStorage.setItem(VIEW_KEY, bad);
      applySpaceView();
      expect([root.dataset.perf, root.dataset.spaceOff]).toEqual([undefined, undefined]);
    }
    saveSpaceView({ perf: null, off: [] });
    expect(localStorage.getItem(VIEW_KEY)).toBeNull();
  });
});
