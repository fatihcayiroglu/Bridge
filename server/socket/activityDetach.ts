// server/socket/activityDetach.ts
//
// ── SES AYRILMASI = AKTİVİTE KATILIMININ SONU ──────────────────────────────
//
// Aktiviteler bir SES ODASI özelliğidir: yetki `voice:<channelId>` Socket.IO
// odasından türetilir (`activities.ts` → `_authorizeActivityChannel`). Bu
// yüzden bir soket o odadan çıktığında aktivite katılımı da sona ermelidir;
// aksi hâlde `participants` listesinde hayalet kullanıcı kalır, host çıktığında
// oturum kapanmaz ve kanalda yetim bir aktivite kaydı birikir.
//
// Ses ayrılmasının İKİ taşıyıcısı var:
//   1. P2P yol — `handlers/voice.ts` → `leaveVoice()`
//   2. SFU yolu — `handlers/mediasoup/index.ts` → `sfu:leave` ve kanal değişimi
//
// İkisi de bu yardımcıyı çağırır. Böylece temizlik kuralı tek yerde yaşar ve
// yeni bir ayrılma yolu eklendiğinde kopyalanmış mantık ayrışmaz.
//
// Fail-safe sözleşmesi: aktivite deposu çökse bile ses ayrılması ASLA
// düşmemelidir. Hata yalnız loglanır (kanal kimliği ve hata ayrıntısı sınırlı).

import logger from '../lib/logger';

export interface ActivityDetachSocket {
  /** `registerActivityHandlers` bu callback'i sokete bağlar. */
  leaveActivitiesForChannel?: (channelId: string) => Promise<void>;
  /** Set by `registerControllerPassHandlers`; it never rejects. */
  leaveControllerPassForChannel?: (channelId: string) => Promise<void>;
  /** Set by `registerSocialWorldHandlers`; it never rejects. */
  leaveSocialWorldForChannel?: (channelId: string) => Promise<void>;
}

/**
 * `channelId` ses odasından ayrılan soketin aktivite katılımını kaldırır.
 * Soket bir aktiviteye katılmadıysa çağrı sessizce no-op olur (kapsam
 * `activities.ts` içindeki `joinedActivityChannels` kümesidir).
 */
export async function detachActivitiesForVoiceChannel(
  socket: ActivityDetachSocket,
  channelId: string,
  origin: string,
): Promise<void> {
  if (!channelId) return;
  // Control of a shared game never outlives the voice room that authorized it.
  await socket.leaveControllerPassForChannel?.(channelId);
  await socket.leaveSocialWorldForChannel?.(channelId);
  if (typeof socket.leaveActivitiesForChannel !== 'function') return;
  try {
    await socket.leaveActivitiesForChannel(channelId);
  } catch (err) {
    logger.warn(
      { err, event: 'voice.activity_detach_failed', origin, channelId },
      'Voice departure could not detach activity participation',
    );
  }
}
