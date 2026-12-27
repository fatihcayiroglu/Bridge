// Bridge v1.125 — product-level preferences that are intentionally local to a
// client installation. These values affect presentation/optional assistance;
// they are not authorization or privacy policy decisions on the server.
import { BridgeRegistry } from './bridge-registry.ts';

export type UiDensity = 'comfortable' | 'compact';

export const TEXT_SIZES = ['classic', 'standard', 'large', 'larger'] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

const DENSITY_KEY = 'bridge_ui_density';
const TEXT_SIZE_KEY = 'bridge_text_size';
const AI_KEY = 'bridge_ai_assistance';

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function getUiDensity(): UiDensity {
  return storage()?.getItem(DENSITY_KEY) === 'compact' ? 'compact' : 'comfortable';
}

export function setUiDensity(value: UiDensity): UiDensity {
  const next: UiDensity = value === 'compact' ? 'compact' : 'comfortable';
  storage()?.setItem(DENSITY_KEY, next);
  document.documentElement.dataset.uiDensity = next;
  document.dispatchEvent(new CustomEvent('bridge:ui-density-changed', { detail: { density: next } }));
  return next;
}

/** How large text is (css/tokens.css --font-scale). "classic" is the size Bridge had before; "standard" is the default. */
export function getTextSize(): TextSize {
  const stored = storage()?.getItem(TEXT_SIZE_KEY);
  return (TEXT_SIZES as readonly string[]).includes(stored ?? '') ? stored as TextSize : 'standard';
}

export function setTextSize(value: TextSize): TextSize {
  const next: TextSize = (TEXT_SIZES as readonly string[]).includes(value) ? value : 'standard';
  storage()?.setItem(TEXT_SIZE_KEY, next);
  document.documentElement.dataset.textSize = next;
  document.dispatchEvent(new CustomEvent('bridge:text-size-changed', { detail: { textSize: next } }));
  return next;
}

export function getAiAssistanceEnabled(): boolean {
  // Privacy-first: absence is OFF. No AI request is permitted merely because a
  // server happens to have an AI provider configured.
  return storage()?.getItem(AI_KEY) === 'enabled';
}

export function setAiAssistanceEnabled(enabled: boolean): boolean {
  const next = Boolean(enabled);
  storage()?.setItem(AI_KEY, next ? 'enabled' : 'disabled');
  document.documentElement.dataset.aiAssistance = next ? 'enabled' : 'disabled';
  document.dispatchEvent(new CustomEvent('bridge:ai-assistance-changed', { detail: { enabled: next } }));
  return next;
}

export function initProductPreferences(): void {
  document.documentElement.dataset.uiDensity = getUiDensity();
  document.documentElement.dataset.textSize = getTextSize();
  document.documentElement.dataset.aiAssistance = getAiAssistanceEnabled() ? 'enabled' : 'disabled';

  BridgeRegistry.register('getUiDensity', getUiDensity);
  BridgeRegistry.register('setUiDensity', setUiDensity);
  BridgeRegistry.register('getTextSize', getTextSize);
  BridgeRegistry.register('setTextSize', setTextSize);
  BridgeRegistry.register('getAiAssistanceEnabled', getAiAssistanceEnabled);
  BridgeRegistry.register('setAiAssistanceEnabled', setAiAssistanceEnabled);
}

initProductPreferences();
