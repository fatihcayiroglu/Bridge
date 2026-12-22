// client/js/core/voice-actions.ts
//
// Svelte `use:` eylemleri — uzak ses/görüntü elemanlarının bağlanması.

import { BridgeRegistry } from './bridge-registry.js';

export function setSrcObject(el: HTMLMediaElement | null, stream: MediaStream | null) {
  if (el) el.srcObject = stream;
  return {
    update(next: MediaStream | null): void {
      if (el) el.srcObject = next;
    },
  };
}

/** `setSinkId` destekleyen eleman. Tarayıcıların bir kısmında yoktur. */
type SinkCapable = HTMLMediaElement & { setSinkId?(id: string): Promise<void> };

export const VOICE_OUTPUT_DEVICE_CHANGED = 'bridge:voice-output-device-changed';
const speakerKey = 'bridge:device:speaker';
const legacySpeakerKey = 'bridge-speaker';

export function readSavedSpeakerDevice(): string | null {
  try {
    return (localStorage.getItem(speakerKey) ?? localStorage.getItem(legacySpeakerKey)) || null;
  } catch { return null; }
}

// Output changes can finish asynchronously. Serialize each element's requests
// so an earlier choice cannot finish after a newer choice or default reset.
const pendingSinks = new WeakMap<HTMLMediaElement, Promise<void>>();

function routeSpeaker(el: HTMLMediaElement, deviceId: string): void {
  const setSink = (el as SinkCapable).setSinkId;
  if (typeof setSink !== 'function') return;
  const apply = async () => {
    try { await setSink.call(el, deviceId); }
    catch { /* Keep the browser's current route if the requested device is unavailable. */ }
  };
  const pending = pendingSinks.get(el);
  const change = pending ? pending.then(apply) : apply();
  pendingSinks.set(el, change);
  void change.then(() => {
    if (pendingSinks.get(el) === change) pendingSinks.delete(el);
  });
}

/** Called by the RTC owner after updating its selected output. An empty ID resets playback. */
export function applyVoiceOutputDevice(deviceId: string): void {
  try {
    localStorage.setItem(speakerKey, deviceId);
    localStorage.setItem(legacySpeakerKey, deviceId);
  } catch { /* A storage failure must not stop live playback. */ }
  document.querySelectorAll<HTMLMediaElement>('.remote-audio, audio').forEach(el => routeSpeaker(el, deviceId));
  document.dispatchEvent(new Event(VOICE_OUTPUT_DEVICE_CHANGED));
}

/**
 * ════════════════════════════════════════════════════════════════════════════
 * SEÇİLİ HOPARLÖR, SONRADAN GELEN KATILIMCILARA DA UYGULANIR
 * ════════════════════════════════════════════════════════════════════════════
 * KAPATILAN GERÇEK KUSUR: `BridgeRTC.setSpeakerDevice()` yalnızca O ANDA
 * belgede bulunan `.remote-audio` elemanlarına `setSinkId` uyguluyordu.
 * Uzak ses elemanları ise katılımcı geldikçe `{#each}` tarafından ÜRETİLİR.
 *
 * Sonuç: kullanıcı hoparlörü değiştirir, sonra biri kanala katılır — o kişinin
 * sesi VARSAYILAN cihazdan çıkar. Aynı görüşmede bazı kişiler seçilen
 * cihazdan, bazıları varsayılandan duyulur. Kulaklık/hoparlör karışımı yankı
 * teşhisini de bulanıklaştırır: kullanıcı "kulaklıktayım" der ama bir kısım
 * ses hoparlörden çıkıyordur.
 *
 * Bu eylem, eleman OLUŞTUĞU anda seçili çıkışı uygular; kaynak yine tek
 * yerdir (RTC sahibinin `selectedSpeakerId` alanı), burada ikinci bir tercih
 * deposu TUTULMAZ.
 */
export function applySelectedSink(el: HTMLMediaElement | null): void {
  if (!el) return;
  const rtc = BridgeRegistry.get<{ selectedSpeakerId?: string | null }>('rtc');
  const deviceId = rtc?.selectedSpeakerId;
  if (!deviceId) return;                       // varsayılan cihaz — dokunma
  routeSpeaker(el, deviceId);
}

/**
 * Uzak ses elemanı: akışı bağlar ve seçili çıkışı uygular.
 *
 * Tek bir `use:` içinde toplanır ki bir yeni katılımcı elemanı bunlardan
 * yalnızca birini almış olamasın.
 */
export function remoteAudio(el: HTMLMediaElement, stream: MediaStream | null) {
  setSrcObject(el, stream);
  applySelectedSink(el);
  return {
    update(next: MediaStream | null) {
      setSrcObject(el, next);
      applySelectedSink(el);
    },
  };
}
