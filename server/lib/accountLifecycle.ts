// server/lib/accountLifecycle.ts
//
// KİŞİSEL VERİ YAŞAM DÖNGÜSÜ — TEK KANONİK POLİTİKA
//
// ════════════════════════════════════════════════════════════════════════════
// NEDEN AÇIK BİR POLİTİKA TABLOSU
// ════════════════════════════════════════════════════════════════════════════
// Canlı şemada kullanıcıya referans veren 53 tablo vardır, ama `users`
// tablosuna giden YALNIZCA 3 yabancı anahtar vardır:
//
//     server_event_rsvp.user_id  → CASCADE
//     server_events.creator_id   → SET NULL
//     user_ap_keys.userId        → CASCADE
//
// Yani veritabanı seviyesinde İŞLEYEN BİR CASCADE YOKTUR. Düz bir
// `DELETE FROM users` 50 tabloda ASILI KALMIŞ referans bırakır: yazarı
// olmayan mesajlar, var olmayan bir kullanıcıya erişim veren üyelikler,
// sahibi olmayan yüklemeler.
//
// Bu yüzden her veri sınıfı BURADA açıkça sınıflandırılır. Yeni bir tablo
// eklenip buraya yazılmazsa `assertPolicyCoversSchema()` testi DÜŞER —
// sessizce unutulamaz.
//
// ── SINIFLAR ──────────────────────────────────────────────────────────────
//   DELETE       : satır tamamen silinir (yalnızca o kullanıcıya ait).
//   ANONYMIZE    : satır KALIR, kimlik bağı koparılır. Paylaşılan sohbet
//                  bağlamı başkalarının verisidir; silmek onların
//                  geçmişini bozar.
//   RETAIN       : güvenlik/denetim gereği korunur (moderasyon kayıtları).
//   TRANSFER_REQ : silmeden ÖNCE insan kararı gerekir (sunucu sahipliği).

/** Bir veri sınıfının hesap silinirken göreceği işlem. */
export type Disposition = 'DELETE' | 'ANONYMIZE' | 'RETAIN' | 'TRANSFER_REQUIRED';

export interface LifecycleRule {
  table: string;
  /** Kullanıcıyı işaret eden sütun(lar). */
  columns: string[];
  disposition: Disposition;
  /** Neden bu sınıf — karar gerekçesi koda gömülür. */
  why: string;
}

// ════════════════════════════════════════════════════════════════════════════
// POLİTİKA
// ════════════════════════════════════════════════════════════════════════════
export const LIFECYCLE: LifecycleRule[] = [
  // ── Kimlik ve oturum: KOŞULSUZ SİLİNİR ────────────────────────────────
  { table: 'game_result_players',   columns: ['userId'],   disposition: 'DELETE',
    why: 'Kişinin oyun sonuçları; hesapla birlikte gider, turu oynayan ötekilerinki kalır.' },
  { table: 'game_tournament_players', columns: ['userId'], disposition: 'DELETE',
    why: 'Turnuvaya katılım; hesap silinince rakibi bir sonraki tura geçer.' },
  { table: 'game_tournament_wins',  columns: ['winnerId'], disposition: 'DELETE',
    why: 'Kişinin kazandığı eşleşmeler; hesapla birlikte gider.' },
  { table: 'game_tournaments',      columns: ['createdBy', 'winnerId'], disposition: 'ANONYMIZE',
    why: 'Turnuva topluluğundur ve öteki oyuncular için kalır; kimin açtığı ve kazandığı silinir.' },
  { table: 'personal_notes',        columns: ['ownerId'], disposition: 'DELETE',
    why: 'Kişinin kendi notları; yalnız o okur, hesapla birlikte gider (FK CASCADE, migration 131). Sürümleri notla gider.' },
  { table: 'handoffs',              columns: ['userId'], disposition: 'DELETE',
    why: 'Kişinin kendi cihazları arasında bir dakikalık teklif; hesapla birlikte gider (FK CASCADE, migration 133).' },
  { table: 'incidents',             columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Bir olay kaydı kurulumundur ve herkese açık durum sayfasında kalır; kimin açtığı silinir (FK SET NULL, migration 137).' },
  { table: 'channel_whiteboards',   columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Bir tahta kanalındır ve kalır; çizgileri kimseyi anmaz, yalnızca kimin kaydettiği silinir (FK SET NULL, migration 143).' },
  { table: 'incident_subscriptions', columns: ['userId'], disposition: 'DELETE',
    why: 'Kişinin olaylardan haberdar olma isteği; hesapla birlikte gider (FK CASCADE, migration 137).' },
  { table: 'personal_ai_keys',      columns: ['userId'], disposition: 'DELETE',
    why: 'Kişinin kendi yapay zekâ anahtarı (mühürlü); hesapla birlikte gider (FK CASCADE, migration 139).' },
  { table: 'lab_switches',          columns: ['updatedBy'], disposition: 'ANONYMIZE',
    why: 'Bir Labs anahtarı kurulumundur ve kalır; kimin çevirdiği silinir.' },
  { table: 'lab_switch_history',    columns: ['changedBy'], disposition: 'ANONYMIZE',
    why: 'Labs anahtarlarının geçmişi geri almanın dayanağıdır ve kalır; kimin değiştirdiği silinir.' },
  { table: 'automation_workflows',  columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Bir iş akışı topluluğundur ve kalır; kimin yaptığı silinir. Yapanı olmayan akış kimsenin yetkisiyle çalışmaz (lib/automation/runtime.ts) ve durur.' },
  { table: 'automation_versions',   columns: ['savedBy'], disposition: 'ANONYMIZE',
    why: 'Bir iş akışının sürümleri onunla kalır; kimin kaydettiği silinir.' },
  { table: 'automation_runs',       columns: ['startedBy'], disposition: 'ANONYMIZE',
    why: 'Çalışma geçmişi topluluğun kaydıdır; kimin başlattığı silinir.' },
  { table: 'feedback_replies',      columns: ['authorId'], disposition: 'ANONYMIZE',
    why: 'Bir destek yanıtı konuşmanın parçasıdır; yazanın hesabı silinince yanıt kalır, kimin yazdığı silinir (FK SET NULL, migration 126).' },
  { table: 'feedback',              columns: ['userId'],   disposition: 'ANONYMIZE',
    why: 'Geri bildirim işletmecilere yazılmıştır ve kalır; kimin yazdığı silinir. FK zaten SET NULL (migration 125).' },
  { table: 'guardian_links',        columns: ['teenId', 'guardianId'], disposition: 'DELETE',
    why: 'Ebeveyn denetimi bağı; iki taraftan biri hesabını silince bağ anlamını yitirir. FK zaten CASCADE (migration 124).' },
  { table: 'refresh_tokens',        columns: ['userId'],   disposition: 'DELETE',
    why: 'Oturum sürdürme. Hesap gidince hiçbir anlamı yok.' },
  { table: 'e2ee_devices',          columns: ['userId'],   disposition: 'DELETE',
    why: 'Şifreli konuşma cihazları; anahtar paketleri ve davetler onlarla gider.' },
  { table: 'e2ee_log',              columns: ['senderUser'], disposition: 'ANONYMIZE',
    why: 'Şifreli iletiler sırayla okunur; satır silinirse karşı tarafın konuşması kopar. İçerik sunucuda okunamaz.' },
  { table: 'e2ee_files',            columns: ['senderUser'], disposition: 'DELETE',
    why: 'Şifreli konuşmaya gönderilen dosyalar; anahtarı yalnız alıcılarda, içeriği sunucuda okunamaz.' },
  { table: 'moderation_appeals',    columns: ['appellantId'], disposition: 'DELETE',
    why: 'Kişinin kendi itirazı ve yazdıkları; kararın kendisi denetim kaydında kalır.' },
  { table: 'moderation_appeals',    columns: ['originalActorId', 'reviewerId'], disposition: 'ANONYMIZE',
    why: 'Başkasının itirazı kalır; kararı verenin ve inceleyenin kimlik bağı kopar.' },
  { table: 'platform_role_grants',  columns: ['userId'],   disposition: 'DELETE',
    why: 'Kişinin platform rolleri; hesapla birlikte biter. FK zaten CASCADE (migration 112).' },
  { table: 'platform_role_grants',  columns: ['grantedBy'], disposition: 'ANONYMIZE',
    why: 'Rol başkasınındır ve kalır; kimin verdiği yönetim kaydındadır.' },
  { table: 'platform_roles',        columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Rolü başkaları kullanıyor olabilir; rol kalır, yapanın kimliği kopar.' },
  { table: 'trusted_sessions',      columns: ['userId'],   disposition: 'DELETE',
    why: 'Sahibin kendi cihazı olarak işaretlediği oturumlar; oturumla ve hesapla birlikte gider (FK CASCADE, migration 145).' },
  { table: 'account_activity',      columns: ['userId'],   disposition: 'DELETE',
    why: 'Hesabın son güvenlik olayları; yalnız sahibine gösterilir.' },
  { table: 'oauth_tokens',          columns: ['userId'],   disposition: 'DELETE',
    why: 'Üçüncü taraf erişim jetonu — sır niteliğinde.' },
  { table: 'webauthn_credentials',  columns: ['userId'],   disposition: 'DELETE',
    why: 'Donanım anahtarı kaydı; kimlik doğrulama sırrı.' },
  { table: 'user_ap_keys',          columns: ['userId'],   disposition: 'DELETE',
    why: 'ActivityPub ÖZEL anahtarı. FK zaten CASCADE.' },
  { table: 'push_subscriptions',    columns: ['userId'],   disposition: 'DELETE',
    why: 'Cihaz bildirim adresi — kişisel.' },
  { table: 'native_push_tokens',    columns: ['userId'],   disposition: 'DELETE',
    why: 'Cihaz bildirim jetonu — kişisel.' },
  { table: 'fcm_tokens',            columns: ['userId'],   disposition: 'DELETE',
    why: 'Cihaz bildirim jetonu — kişisel.' },

  // ── Kişisel tercih ve türetilmiş durum ────────────────────────────────
  { table: 'notification_prefs',    columns: ['userId'],   disposition: 'DELETE',
    why: 'Yalnızca bu kullanıcıya ait tercih.' },
  { table: 'notification_keywords', columns: ['userId'], disposition: 'DELETE',
    why: 'Kullanıcının sunucu bazlı watch-word bildirim tercihleri; kişisel.' },
  { table: 'unread_counts',         columns: ['userId'],   disposition: 'DELETE',
    why: 'Türetilmiş okunmamış sayacı; kişisel.' },
  { table: 'channel_read_positions', columns: ['userId'], disposition: 'DELETE',
    why: 'Kullanıcının kanal başına kronolojik okuma konumu; kişisel türetilmiş durum.' },
  { table: 'saved_messages',        columns: ['userId'],   disposition: 'DELETE',
    why: 'Kullanıcının kendi kaydettiği mesaj yer imleri; kimseyle paylaşılmaz.' },
  { table: 'message_reports',       columns: ['reporterId'], disposition: 'DELETE',
    why: 'Kullanıcının kendi gönderdiği açık/kapalı mesaj raporu; reporter FK zaten CASCADE.' },
  { table: 'soundboard_user_stats', columns: ['userId'],   disposition: 'DELETE',
    why: 'Kullanıcının kişisel favori ve çalma geçmişi; FK zaten CASCADE.' },
  { table: 'onboarding_completions',columns: ['userId'],   disposition: 'DELETE',
    why: 'Kullanıcının kendi tanıtım turu ilerlemesi; kimseyle paylaşılmaz.' },
  { table: 'user_badges',           columns: ['userId'],   disposition: 'DELETE',
    why: 'Kullanıcının kendi profil rozetleri; profil gidince anlamsız.' },
  { table: 'user_connections',      columns: ['userId'],   disposition: 'DELETE',
    why: 'Bağlı hesaplar — kişisel ve sır içerebilir.' },
  { table: 'scheduled_msgs',        columns: ['userId'],   disposition: 'DELETE',
    why: 'Henüz gönderilmemiş taslak; kimse görmedi.' },
  { table: 'bot_ratings',           columns: ['userId'],   disposition: 'DELETE',
    why: 'Kullanıcının bota verdiği kendi puanı; toplam yeniden hesaplanır.' },
  { table: 'server_event_rsvp',     columns: ['user_id'],  disposition: 'DELETE',
    why: 'Katılım beyanı; kişisel. FK zaten CASCADE.' },
  { table: 'game_sdk_grants',       columns: ['userId'],  disposition: 'DELETE',
    why: 'Kullanıcının oyunlara verdiği erişim izinleri (yalnızca jeton özeti). FK zaten CASCADE (migration 103).' },
  { table: 'marketplace_installs',  columns: ['userId'],  disposition: 'DELETE',
    why: 'Kişinin pazar yerinden kurdukları. FK zaten CASCADE (migration 115).' },
  { table: 'marketplace_reports',   columns: ['reporterId'], disposition: 'DELETE',
    why: 'Kişinin paket şikâyetleri; paketle ilgili karar yönetim kaydında kalır. FK zaten CASCADE (migration 115).' },
  { table: 'server_event_invitations', columns: ['user_id'], disposition: 'DELETE',
    why: 'Etkinlik davetinin alıcısı ve yanıtı (bekliyor/kabul/ret); kişisel. FK zaten CASCADE (migration 100).' },
  { table: 'channel_follows',       columns: ['followedByUserId'], disposition: 'DELETE',
    why: 'Kullanıcının kendi kanal takip tercihi; başkasını etkilemez.' },
  { table: 'server_boosts',         columns: ['userId'],   disposition: 'DELETE',
    why: 'Kullanıcının sunucuya verdiği kendi destek kaydı.' },
  { table: 'canvas_strokes',        columns: ['userId'],   disposition: 'DELETE',
    why: 'Kullanıcının kendi tuval çizimleri; paylaşılan içerik değil.' },

  // ── Sosyal graf: KARŞILIKLI, İKİ YÖN DE SİLİNİR ───────────────────────
  { table: 'friendships',           columns: ['userId', 'friendId'],   disposition: 'DELETE',
    why: 'Karşılıklı bağ. Tek yön kalırsa hayalet arkadaş görünür.' },
  { table: 'blocks',                columns: ['blockerId', 'blockedId'], disposition: 'DELETE',
    why: 'Hesap gidince engelin konusu kalmaz.' },

  // ── Üyelik ve erişim: SİLİNİR (aksi hâlde hayalet erişim) ─────────────
  { table: 'members',               columns: ['userId'],   disposition: 'DELETE',
    why: 'Üyelik erişim HAKKIDIR. Kalırsa var olmayan bir kimliğe yetki verir.' },
  { table: 'group_dm_members',      columns: ['userId'],   disposition: 'DELETE',
    why: 'Grup DM üyeliği erişim hakkıdır.' },
  { table: 'channel_overrides',     columns: ['targetId'], disposition: 'DELETE',
    why: 'Kullanıcıya özel kanal izni; hedef yoksa anlamsız.' },

  // ── Paylaşılan içerik: ANONİMLEŞTİRİLİR ───────────────────────────────
  // Bu satırlar YALNIZCA silinen kullanıcının verisi DEĞİLDİR. Bir sohbet
  // karşılıklıdır; mesajları silmek KALAN kullanıcıların geçmişini deler.
  // Sektör standardı da budur: içerik kalır, kimlik bağı kopar.
  { table: 'messages',              columns: ['userId'],   disposition: 'ANONYMIZE',
    why: 'Paylaşılan sohbet bağlamı; kalan üyelerin geçmişi korunur.' },
  { table: 'dm_messages',           columns: ['userId'],   disposition: 'ANONYMIZE',
    why: 'Karşı tarafın da konuşmasıdır.' },
  { table: 'group_dm_messages',     columns: ['userId'],   disposition: 'ANONYMIZE',
    why: 'Grup sohbeti; diğer katılımcıların geçmişi.' },
  { table: 'thread_messages',       columns: ['userId'],   disposition: 'ANONYMIZE',
    why: 'Konu başlığı altındaki paylaşılan tartışma.' },
  { table: 'voice_messages',        columns: ['userId'],   disposition: 'ANONYMIZE',
    why: 'Gönderildiği sohbetin parçası.' },
  { table: 'threads',               columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Konu başlığı başkalarınca kullanılıyor olabilir.' },
  { table: 'channel_pages',         columns: ['createdBy', 'updatedBy'], disposition: 'ANONYMIZE',
    why: 'Kanalın ortak notları ve wikisi; yazan ayrılınca kaybolmamalı.' },
  { table: 'channel_page_versions', columns: ['savedBy'],  disposition: 'ANONYMIZE',
    why: 'Ortak sayfanın önceki halleri; sayfayla birlikte silinir.' },
  { table: 'channel_tasks',         columns: ['createdBy', 'assigneeId'], disposition: 'ANONYMIZE',
    why: 'Kanalın ortak işleri; iş kalır, kişinin kimlik bağı kopar.' },
  { table: 'channel_forms',         columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Kanalın ortak formu ve topluluğun verdiği yanıtlar; yapan ayrılınca kaybolmamalı.' },
  { table: 'channel_form_responses', columns: ['userId'], disposition: 'DELETE',
    why: 'Kişinin kendi yanıtı; kişiyle birlikte gider.' },
  { table: 'media_collections',     columns: ['userId'], disposition: 'DELETE',
    why: 'Kişinin kendi çalma listeleri ve albümleri; kanala paylaşılmış olsa da kişiyle birlikte gider.' },
  { table: 'media_settings',        columns: ['userId'], disposition: 'DELETE',
    why: 'Kişinin oynatma geçmişi ayarı.' },
  { table: 'media_history',         columns: ['userId'], disposition: 'DELETE',
    why: 'Kişinin kendi oynatma geçmişi.' },
  { table: 'polls',                 columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Anket sonuçları topluluğun verisidir.' },
  { table: 'invites',               columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Davet hâlâ geçerli olabilir; sunucunun işleyişine ait.' },
  { table: 'server_emojis',         columns: ['uploadedBy'], disposition: 'ANONYMIZE',
    why: 'Sunucunun varlığı; yükleyen ayrılınca emoji kaybolmamalı.' },
  { table: 'server_gifs',           columns: ['uploadedBy'], disposition: 'ANONYMIZE',
    why: 'Sunucunun ortak GIF varlığı; yükleyen ayrılınca kaybolmamalı.' },
  { table: 'soundboard',            columns: ['uploadedBy'], disposition: 'ANONYMIZE',
    why: 'Sunucunun ortak ses varlığı; yükleyen ayrılınca kaybolmamalı.' },
  { table: 'sticker_packs',         columns: ['authorId'],  disposition: 'ANONYMIZE',
    why: 'Sunucunun varlığı; çıkartmalar korunur.' },
  { table: 'server_templates',      columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Başkaları bu şablonu kullanıyor olabilir.' },
  { table: 'automod_rules',         columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Sunucu koruması çalışmaya devam etmeli.' },
  { table: 'reaction_roles',        columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Sunucu otomasyonu çalışmaya devam etmeli.' },
  { table: 'channel_bridges',       columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Köprü sunucular arası; kurucu ayrılınca kopmamalı.' },
  { table: 'outgoing_webhooks',     columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Sunucu entegrasyonu çalışmaya devam etmeli.' },
  // ── POLİTİKA BOŞLUĞU KAPATILDI ──────────────────────────────────────────
  // `webhooks` (GELEN kanal webhook'ları) ve `podcast_episodes` şemada
  // `createdBy` taşıyor ama politikada SINIFLANDIRILMAMIŞTI. Sınıflandırılmayan
  // bir tablo hesap silme sırasında ATLANIR: kullanıcı hesabını sildikten sonra
  // kişisel referansı bu satırlarda GERİDE KALIRDI (silme hakkı ihlali) ve
  // kalan referans temizlik/bütünlük işlerini de yanıltabilirdi.
  //
  // Sınıflandırma kardeş kayıtlarla aynı gerekçeye dayanır: bunlar SUNUCUYA ait
  // entegrasyon/içeriktir; kurucusu ayrılınca çalışmayı sürdürmeleri gerekir,
  // bu yüzden satır silinmez, kişisel bağ ANONİMLEŞTİRİLİR.
  { table: 'webhooks',              columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Kanal webhook entegrasyonu kurucusu ayrılınca da çalışmaya devam etmeli.' },
  { table: 'podcast_episodes',      columns: ['createdBy'], disposition: 'ANONYMIZE',
    why: 'Yayınlanmış bölüm sunucu içeriğidir; kaydı silmek diğer üyelerin '
       + 'erişimini koparırdı. Kişisel bağ anonimleştirilir.' },
  { table: 'uploads',               columns: ['userId'],    disposition: 'ANONYMIZE',
    why: 'Dosya hâlâ bir mesajda REFERANSLI olabilir. Kaydı silmek temizlik '
       + 'işinin dosyayı sahipsiz sanmasına ve SİLMESİNE yol açardı.' },
  // Final21 Faz 19: tek kural iki sütunu da ANONİMLEŞTİRİYORDU; gerekçe ise "userId satırları
  // silinir" diyordu. Kişiye GELEN bildirimler kimsenin okuyamayacağı `deleted-user` satırları
  // olarak kalıyordu. Kural gerekçesine uygun olarak ikiye ayrıldı.
  { table: 'notifications',         columns: ['userId'], disposition: 'DELETE',
    why: 'Kişiye gelen bildirimler yalnızca onun okuması içindir; alıcı gidince anlamsız.' },
  // P10 (2026-12-10, migration 106): a personal-data access request exists only for the person who made it; with the
  // account gone nobody can receive the answer. The operator who closed someone else's request keeps no link to it.
  { table: 'personal_data_requests', columns: ['userId'], disposition: 'DELETE',
    why: 'Erişim talebi yalnızca talep eden içindir; hesap silinince yanıtlanacak kimse kalmaz.' },
  { table: 'personal_data_requests', columns: ['closedBy'], disposition: 'ANONYMIZE',
    why: 'Talebi kapatan operatörün kimliği koparılır; talep kaydı sahibine aittir.' },
  { table: 'notifications',         columns: ['actorId'], disposition: 'ANONYMIZE',
    why: 'Kişinin tetiklediği bildirim BAŞKASININ gelen kutusudur; satır kalır, kimlik bağı kopar.' },
  // P7 B5 (#336, migration 085): a report ABOUT this person carries a snapshot of the
  // reported message. The report belongs to the server's moderation, not to the
  // author; the snapshot follows the message's own policy above — the text stays,
  // the author id and the name shown on it are removed (accountErasure.ts).
  { table: 'message_reports',       columns: ['evidenceAuthorId'], disposition: 'ANONYMIZE',
    why: 'Şikâyet kanıtı sunucu moderasyonuna aittir; mesajla aynı politika: metin kalır, '
       + 'yazar kimliği ve görünen adı kaldırılır.' },

  // ── Federasyon: uzak taraf zaten kopyaya sahip ────────────────────────
  { table: 'ap_activities',         columns: ['actorUserId', 'targetUserId'], disposition: 'ANONYMIZE',
    why: 'Federe kayıt; uzak sunucularda kopyası var.' },
  { table: 'ap_announces',          columns: ['fromUserId', 'targetUserId'],  disposition: 'ANONYMIZE',
    why: 'Federe etkileşim kaydı; uzak sunucularda kopyası bulunur.' },
  { table: 'ap_follows',            columns: ['targetUserId'], disposition: 'DELETE',
    why: 'Takip ilişkisi; hedef gidince anlamsız.' },
  { table: 'ap_likes',              columns: ['fromUserId', 'targetUserId'], disposition: 'ANONYMIZE',
    why: 'Federe etkileşim kaydı.' },
  { table: 'ap_messages',           columns: ['targetUserId'], disposition: 'ANONYMIZE',
    why: 'Federe mesaj kaydı; uzak sunucularda kopyası bulunur.' },
  { table: 'ap_outgoing_follows',   columns: ['fromUserId'], disposition: 'DELETE',
    why: 'Kullanıcının kendi başlattığı federe takip isteği.' },

  // ── Güvenlik/denetim: KORUNUR ─────────────────────────────────────────
  // Moderasyon kayıtları sunucunun GÜVENLİĞİ için tutulur: bir yasaklama
  // kaydının kimin tarafından yapıldığı, hesap silinse de sunucu
  // yöneticileri için gereklidir. Silinen kullanıcı adına değil, EYLEME
  // aittir.
  { table: 'audit_logs',            columns: ['actorId', 'targetId'], disposition: 'RETAIN',
    why: 'Moderasyon denetim izi; sunucu güvenliği gereği korunur.' },
  { table: 'client_error_events',   columns: ['user_id'], disposition: 'ANONYMIZE',
    why: 'Hata teşhisi için tutulur; kimlik bağı teşhis için gereksizdir.' },
  { table: 'bot_marketplace',       columns: ['submittedBy'], disposition: 'ANONYMIZE',
    why: 'Pazar yerindeki bot listesi başkalarınca kuruluyor olabilir; '
       + 'liste kalır, gönderen kimliği kopar.' },
  { table: 'marketplace_publishers', columns: ['userId'], disposition: 'ANONYMIZE',
    why: 'Paketleri başkaları kullanıyor olabilir; yayıncının seçtiği herkese açık ad ve anahtar kalır, hesap bağı kopar.' },
  { table: 'marketplace_versions',  columns: ['reviewedBy'], disposition: 'RETAIN',
    why: 'Sürümü kimin incelediği moderasyon denetim izidir, bot_marketplace_reviews ile aynı gerekçe.' },
  { table: 'bot_marketplace_reviews', columns: ['reviewerId'], disposition: 'RETAIN',
    why: 'Yönetici onay/ret kaydı — moderasyon denetim izidir, '
       + 'audit_logs ile aynı gerekçeyle korunur.' },

  // ── İNSAN KARARI GEREKTİRİR ───────────────────────────────────────────
  { table: 'servers',               columns: ['ownerId'], disposition: 'TRANSFER_REQUIRED',
    why: 'Bir sunucunun sahipsiz kalması KABUL EDİLEMEZ; sessiz devir de '
       + 'kabul edilemez. Silmeden önce devir veya sunucu silme gerekir.' },
  { table: 'bots',                  columns: ['ownerId'], disposition: 'TRANSFER_REQUIRED',
    why: 'Bot bir sunucuda aktif olabilir; sahibi olmadan yönetilemez.' },
  { table: 'group_dm_conversations',columns: ['ownerId'], disposition: 'TRANSFER_REQUIRED',
    why: 'Grup DM sahipliği; diğer katılımcılar konuşmayı kaybetmemeli.' },
  { table: 'server_events',         columns: ['creator_id'], disposition: 'RETAIN',
    why: 'FK zaten SET NULL; etkinlik katılımcılar için kalır.' },
];

/** Anonimleştirilmiş satırların işaret ettiği değişmez kimlik. */
export const TOMBSTONE_USER_ID = 'deleted-user';

export function rulesFor(d: Disposition): LifecycleRule[] {
  return LIFECYCLE.filter(r => r.disposition === d);
}

/** Politikanın kapsadığı tablo adları. */
export function coveredTables(): Set<string> {
  return new Set(LIFECYCLE.map(r => r.table));
}
