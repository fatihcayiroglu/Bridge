// client/js/core/voice-echo-report.ts
//
// YANKI TEŞHİS RAPORU — makine doldurabileceği her alanı doldurur.
//
// ════════════════════════════════════════════════════════════════════════════
// NEDEN VAR
// ════════════════════════════════════════════════════════════════════════════
// Yankı bildirimi geldiğinde sorulan Q1–Q5 formunun yarısı ELLE doldurulamaz
// bilgidir: `getSettings()` çıktısı, çıkış cihazının varsayılan olup olmadığı,
// tarayıcı ve işletim sistemi. Bunları kullanıcıdan istemek hem zahmetli hem
// de hataya açıktır — ve form boş döndüğünde teşhis hiç başlamaz.
//
// Bu modül ÖLÇÜLEBİLİR olanı ölçer, ölçülemeyeni (kulakla verilen kararlar)
// boş bırakır. Kullanıcıya kalan iş: dinlemek ve üç satır işaretlemek.
//
// ── GİZLİLİK ──────────────────────────────────────────────────────────────
// Rapor DIŞARI GÖNDERİLMEZ; yalnızca panoya kopyalanır ve kullanıcı nereye
// yapıştıracağına kendi karar verir. İçeriğe ASLA girmeyenler:
//   · IP adresi, ICE adayı, aday tipi, sunucu adresi
//   · TURN/STUN kimlik bilgileri
//   · oturum jetonu, kullanıcı kimliği, kanal kimliği
//   · mesaj içeriği
// Cihaz ETİKETİ dahil edilir (ör. "MacBook Pro Mikrofonu") çünkü yankı
// teşhisinde donanım belirleyicidir; bu etiket zaten kullanıcının kendi
// ekranında görünür ve ağ üzerinden hiçbir yere gitmez.

'use strict';

import { locale } from './i18n/index.ts';
import type { VoiceDiagnosticsSnapshot } from './voice-diagnostics.js';

export interface EchoReportInput {
  snapshot: VoiceDiagnosticsSnapshot | null;
  /** `navigator.userAgent` — test edilebilirlik için dışarıdan verilir. */
  userAgent?: string;
  /** `navigator.platform` benzeri; yoksa userAgent'tan çıkarılır. */
  platform?: string;
}

/** Üç durumlu değeri form diline çevirir. Uydurmaz. */
function triState(value: boolean | 'unknown' | null | undefined): string {
  if (value === true) return 'true';
  if (value === false) return 'false';
  return 'unknown';
}

/**
 * Tarayıcı adı ve ana sürüm.
 *
 * Tam `userAgent` KOPYALANMAZ: parmak izi yüzeyini gereksiz genişletir ve
 * teşhis için yalnızca motor + sürüm gerekir.
 */
export function browserName(ua: string): string {
  if (!ua) return 'unknown';
  const patterns: [RegExp, string][] = [
    [/Edg\/(\d+)/,                'Edge'],
    [/OPR\/(\d+)/,                'Opera'],
    [/Firefox\/(\d+)/,            'Firefox'],
    [/Chrome\/(\d+)/,             'Chrome'],
    [/Version\/(\d+).*Safari/,    'Safari'],
  ];
  for (const [re, name] of patterns) {
    const m = ua.match(re);
    if (m) return `${name} ${m[1]}`;
  }
  return 'unknown';
}

/** İşletim sistemi ailesi. Sürüm ayrıntısı teşhis için gerekmez. */
export function osName(ua: string, platform?: string): string {
  const src = `${ua} ${platform ?? ''}`;
  // ── MOBİL ÖNCE SINANIR ────────────────────────────────────────────────────
  // iOS user-agent'ı "like Mac OS X" içerir ve Android'inki "Linux" içerir.
  // Masaüstü desenleri önce sınanırsa her iPhone macOS, her Android Linux
  // olarak raporlanır. Yankı teşhisinde bu ayrım BELİRLEYİCİDİR: mobil
  // platformlarda donanım yankı gidericisi devrededir ve tarayıcı tarafındaki
  // `echoCancellation` kısıtı farklı davranır.
  if (/iPhone|iPad|iPod|iOS/.test(src))                      return 'iOS';
  if (/Android/.test(src))                                   return 'Android';
  // `navigator.platform` en yaygın Windows değeri olarak "Win32" döndürür
  // (64-bit'te bile) ve macOS'ta "MacIntel" döndürür; ikisi de eşleşmeliydi.
  if (/Windows|Win32|Win64|WinCE/.test(src))                 return 'Windows';
  if (/Mac OS X|Macintosh|MacIntel|MacPPC/.test(src))        return 'macOS';
  if (/Linux|X11/.test(src))                                  return 'Linux';
  return 'unknown';
}

/**
 * Çıkış cihazı SİSTEM VARSAYILANI mı?
 *
 * Q5'in konusu budur: varsayılan dışında bir cihaz seçiliyse tarayıcı
 * `setSinkId` ile yönlendirir ve Chrome'un yankı gidericisi VARSAYILAN render
 * akışını referans aldığı için o sesi iptal edemez.
 */
export function outputIsDefault(snapshot: VoiceDiagnosticsSnapshot | null): string {
  if (!snapshot) return 'unknown';
  if (snapshot.selectedOutputUnavailable) return locale.current === 'tr' ? 'other (seçili cihaz bulunamadı)' : 'other (the chosen device is missing)';
  const label = snapshot.outputDeviceLabel;
  if (!label) return 'unknown';
  return /varsayılan|default/i.test(label) ? 'system default' : `other (${label})`;
}

/**
 * Q1–Q5 formunu ÖLÇÜLEBİLİR alanları doldurulmuş halde üretir.
 *
 * Kulakla verilecek kararlar (Q1, Q2, Q3 ve PASS/FAIL satırları) BİLEREK boş
 * bırakılır — onları tahmin etmek raporu değersiz kılardı.
 */
export function buildEchoReport(input: EchoReportInput): string {
  const { snapshot } = input;
  const ua = input.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const platform = input.platform
    ?? (typeof navigator !== 'undefined' ? (navigator as { platform?: string }).platform : undefined);

  const audio = snapshot?.appliedAudio.audio;
  const trackLive = snapshot?.appliedAudio.trackLive === true;

  // Track yoksa `getSettings()` hiçbir şey söylemez. "false" yazmak YANLIŞ
  // olurdu: ölçüm yapılamadı demek, kapalı demek değildir.
  const measured = trackLive && snapshot?.appliedAudio.supported === true;

  // ── ÖLÇÜM KAYNAĞI ────────────────────────────────────────────────────────
  // Mikrofon testi track'i, aramanın KENDİSİ değildir — aynı kısıtlarla
  // alınır ama ayrı bir yakalamadır. Raporun bunu söylemesi şart: aksi halde
  // tek kişilik bir ölçüm, iki kişilik bir aramanın kanıtı gibi okunur.
  // A report for whoever helps: in Turkish for people who use Bridge in Turkish, in English for everybody else.
  const say = (tr: string, en: string): string => locale.current === 'tr' ? tr : en;
  const source = snapshot?.appliedAudioSource ?? 'none';
  const sourceLabel = source === 'call' ? say("canlı arama track'i (kesin)", 'track of the running call (certain)')
    : source === 'mic-test' ? say("mikrofon testi track'i — arama kısıtlarıyla alındı, VEKİL ölçüm", 'track of the microphone test — taken with the constraints of a call, a STAND-IN')
      : say('ölçüm yok', 'nothing measured');
  const yesNo = say('[EVET/HAYIR]', '[YES/NO]');
  const row = (tr: string, en: string, value: string): string => `${say(tr, en).padEnd(19)}: ${value}`;

  const lines = [
    say('=== BRIDGE YANKI TEŞHİSİ ===', '=== BRIDGE ECHO DIAGNOSIS ==='),
    `${say('zaman', 'time')}: ${new Date().toISOString()}`,
    '',
    say('--- ELLE (kulakla) ---', '--- BY EAR ---'),
    say('Q1 yankı tipi   : [kendi sesim geri geliyor / karşı taraf çift duyuluyor / yankı yok]', 'Q1 kind of echo : [my own voice comes back / the other side is heard twice / no echo]'),
    say('Q2 ekran paylaşımı sesi: [KAPALI / AÇIK]', 'Q2 sound of the shared screen: [OFF / ON]'),
    `${say('Q3 kulaklık — ben', 'Q3 headphones — me')}: ${yesNo}   ${say('karşı taraf', 'other side')}: ${yesNo}`,
    `   ${say('kulaklıkla yankı', 'echo with headphones')}: ${yesNo}`,
    '',
    say('--- OTOMATİK (bu cihaz) ---', '--- MEASURED (this device) ---'),
    row('ölçüm kaynağı', 'measured on', sourceLabel),
    `Q4 echoCancellation: ${measured ? triState(audio?.echoCancellation) : say('unknown (canlı ses track\'i yok — önce "Mikrofon testi"ne basın)', 'unknown (no running audio track — start the microphone test first)')}`,
    `Q4 noiseSuppression: ${measured ? triState(audio?.noiseSuppression) : 'unknown'}`,
    `Q4 autoGainControl : ${measured ? triState(audio?.autoGainControl) : 'unknown'}`,
    `Q4 sampleRate      : ${audio?.sampleRate ?? 'unknown'}`,
    `Q4 channelCount    : ${audio?.channelCount ?? 'unknown'}`,
    row('Q5 çıkış cihazı', 'Q5 output device', outputIsDefault(snapshot)),
    row('   giriş cihazı', '   input device', snapshot?.inputDeviceLabel ?? 'unknown'),
    row('tarayıcı', 'browser', browserName(ua)),
    row('işletim sistemi', 'operating system', osName(ua, platform)),
    row('ses kanalında', 'in a voice channel', snapshot?.inVoice === true ? say('evet', 'yes') : say('hayır', 'no')),
    row('eş sayısı', 'other people', String(snapshot?.peerCount ?? 'unknown')),
    '',
    say('--- SONUÇ (kulakla) ---', '--- RESULT (by ear) ---'),
    `A -> B ${say('ses', 'voice').padEnd(9)}: [PASS/FAIL]`,
    `B -> A ${say('ses', 'voice').padEnd(9)}: [PASS/FAIL]`,
    say('yankı           : [TEMİZ / HÂLÂ YANKILI]', 'echo            : [GONE / STILL THERE]'),
    'mute/deafen     : [PASS/FAIL]',
    say('cihaz değiştirme: [PASS/FAIL]', 'change of device: [PASS/FAIL]'),
    say('çık/tekrar katıl: [PASS/FAIL]', 'leave and rejoin: [PASS/FAIL]'),
    say('ekran paylaşımı : [PASS/FAIL]', 'shared screen   : [PASS/FAIL]'),
    '',
    say('NOT: bu rapor ağ üzerinden hiçbir yere gönderilmez; IP, ICE adayı,', 'NOTE: this report is not sent anywhere; it holds NO IP address, ICE'),
    say('kimlik bilgisi veya mesaj içeriği İÇERMEZ.', 'candidate, credential or message.'),
  ];

  return lines.join('\n');
}
