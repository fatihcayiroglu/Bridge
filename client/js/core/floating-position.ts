export interface FloatingRectInput {
  left: number;
  top: number;
  width: number;
  height: number;
  margin?: number;
}

export interface FloatingPoint {
  left: number;
  top: number;
}

/** What a phone keeps for its camera, its corners and its home indicator (css/tokens.css). */
function kept(side: 'top' | 'right' | 'bottom' | 'left'): number {
  if (typeof document === 'undefined') return 0;
  return Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(`--safe-${side}`)) || 0;
}

/**
 * Keep a floating menu/popover inside the *visual* viewport.
 *
 * `innerWidth/innerHeight` describe the layout viewport and can be larger than
 * the actually visible area while a mobile keyboard or pinch zoom is active.
 * Prefer visualViewport when available, then fail safely to layout viewport.
 */
export function clampFloatingRect(input: FloatingRectInput): FloatingPoint {
  const margin = Math.max(0, Number.isFinite(input.margin) ? input.margin! : 8);
  const visual = typeof window !== 'undefined' ? window.visualViewport : null;
  const viewportLeft = visual?.offsetLeft ?? 0;
  const viewportTop = visual?.offsetTop ?? 0;
  const viewportWidth = visual?.width ?? (typeof window !== 'undefined' ? window.innerWidth : input.width + margin * 2);
  const viewportHeight = visual?.height ?? (typeof window !== 'undefined' ? window.innerHeight : input.height + margin * 2);

  // Messages at the foot stay free as well (toast-place.ts), as far as the menu then still fits.
  const messages = typeof document !== 'undefined' ? Number.parseFloat(document.documentElement.style.getPropertyValue('--toast-room')) || 0 : 0;

  const minLeft = viewportLeft + Math.max(margin, kept('left'));
  const minTop = viewportTop + Math.max(margin, kept('top'));
  const maxLeft = Math.max(minLeft, viewportLeft + viewportWidth - input.width - Math.max(margin, kept('right')));
  const maxTop = Math.max(minTop, viewportTop + viewportHeight - messages - input.height - Math.max(margin, kept('bottom')));

  return {
    left: Math.min(Math.max(input.left, minLeft), maxLeft),
    top: Math.min(Math.max(input.top, minTop), maxTop),
  };
}
