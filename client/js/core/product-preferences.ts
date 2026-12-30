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
const COLOUR_VISION_KEY = 'bridge_colour_vision';

/** D29-02-06: colours for people who tell red from green, or blue from yellow, less well (css/modules/colour-vision.css). */
export const COLOUR_VISIONS = ['typical', 'red-green', 'blue-yellow'] as const;
export type ColourVision = (typeof COLOUR_VISIONS)[number];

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

export function getColourVision(): ColourVision {
  const stored = storage()?.getItem(COLOUR_VISION_KEY);
  return (COLOUR_VISIONS as readonly string[]).includes(stored ?? '') ? stored as ColourVision : 'typical';
}

function showColourVision(value: ColourVision): void {
  if (value === 'typical') delete document.documentElement.dataset.colourVision;
  else document.documentElement.dataset.colourVision = value;
}

export function setColourVision(value: ColourVision): ColourVision {
  const next: ColourVision = (COLOUR_VISIONS as readonly string[]).includes(value) ? value : 'typical';
  if (next === 'typical') storage()?.removeItem(COLOUR_VISION_KEY); else storage()?.setItem(COLOUR_VISION_KEY, next);
  showColourVision(next);
  document.dispatchEvent(new CustomEvent('bridge:colour-vision-changed', { detail: { colourVision: next } }));
  return next;
}

/** D10-34-14: easier reading — a plain face, more space between letters, words and lines (css/modules/reading-ease.css). */
export const READING_STYLES = ['standard', 'easy'] as const;
export type ReadingStyle = (typeof READING_STYLES)[number];
const READING_KEY = 'bridge_reading';

export function getReadingStyle(): ReadingStyle {
  return storage()?.getItem(READING_KEY) === 'easy' ? 'easy' : 'standard';
}

function showReadingStyle(value: ReadingStyle): void {
  if (value === 'standard') delete document.documentElement.dataset.reading;
  else document.documentElement.dataset.reading = value;
}

export function setReadingStyle(value: ReadingStyle): ReadingStyle {
  const next: ReadingStyle = value === 'easy' ? 'easy' : 'standard';
  if (next === 'standard') storage()?.removeItem(READING_KEY); else storage()?.setItem(READING_KEY, next);
  showReadingStyle(next);
  document.dispatchEvent(new CustomEvent('bridge:reading-style-changed', { detail: { reading: next } }));
  return next;
}

/**
 * D10-34-16: one-handed use of a phone. Off, or the hand that holds it: Bridge then puts the controls that sit at the
 * top of the screen within reach of that thumb (core/ui/ReachBar.svelte) and keeps menus and sheets at the bottom.
 */
export const ONE_HANDED_MODES = ['off', 'left', 'right'] as const;
export type OneHandedMode = (typeof ONE_HANDED_MODES)[number];
const ONE_HANDED_KEY = 'bridge_one_handed';

export function getOneHanded(): OneHandedMode {
  const stored = storage()?.getItem(ONE_HANDED_KEY);
  return (ONE_HANDED_MODES as readonly string[]).includes(stored ?? '') ? stored as OneHandedMode : 'off';
}

function showOneHanded(value: OneHandedMode): void {
  if (value === 'off') delete document.documentElement.dataset.oneHanded;
  else document.documentElement.dataset.oneHanded = value;
}

export function setOneHanded(value: OneHandedMode): OneHandedMode {
  const next: OneHandedMode = (ONE_HANDED_MODES as readonly string[]).includes(value) ? value : 'off';
  if (next === 'off') storage()?.removeItem(ONE_HANDED_KEY); else storage()?.setItem(ONE_HANDED_KEY, next);
  showOneHanded(next);
  document.dispatchEvent(new CustomEvent('bridge:one-handed-changed', { detail: { oneHanded: next } }));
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
  showColourVision(getColourVision());
  showOneHanded(getOneHanded());
  showReadingStyle(getReadingStyle());

  BridgeRegistry.register('getUiDensity', getUiDensity);
  BridgeRegistry.register('setUiDensity', setUiDensity);
  BridgeRegistry.register('getTextSize', getTextSize);
  BridgeRegistry.register('setTextSize', setTextSize);
  BridgeRegistry.register('getColourVision', getColourVision);
  BridgeRegistry.register('setColourVision', setColourVision);
  BridgeRegistry.register('getReadingStyle', getReadingStyle);
  BridgeRegistry.register('setReadingStyle', setReadingStyle);
  BridgeRegistry.register('getOneHanded', getOneHanded);
  BridgeRegistry.register('setOneHanded', setOneHanded);
  BridgeRegistry.register('getAiAssistanceEnabled', getAiAssistanceEnabled);
  BridgeRegistry.register('setAiAssistanceEnabled', setAiAssistanceEnabled);
}

initProductPreferences();
