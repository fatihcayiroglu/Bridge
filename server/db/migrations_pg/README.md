# PostgreSQL Migrations

Bridge'in aktif migration sistemi. Tüm yeni migration'lar buraya eklenir.

## Çalıştırma

```bash
# Tüm migration'ları uygula
npm run db:migrate:pg

# Belirli bir migration'a kadar
DATABASE_URL=postgresql://... node -r ts-node/register db/migrate-postgres.ts up

# Rollback (tek adım)
DATABASE_URL=postgresql://... node -r ts-node/register db/migrate-postgres.ts down
```

## Migration Listesi

| # | Dosya | Açıklama |
|---|-------|----------|
| 001 | client_error_events | Client hata olayları tablosu |
| 002 | refresh_token_reuse_detection | Token tekrar kullanım tespiti |
| 003 | session8_features | DM readAt + Canvas depolama |
| 004 | session9_features | DM messages readAt |
| 005 | session10_social_discover | Rozetler + Keşif güçlendirmesi |
| 006 | move_ap_private_key | AP private key ayrı tabloya taşındı |
| 007 | user_badges | user_badges tablosu |
| 008 | encrypt_ap_private_keys | AP key'leri AES-256-GCM ile şifrele |
| 009 | drop_ap_private_key_plaintext | Düz metin AP key kolonu kaldırıldı |
| 010 | bot_marketplace | Bot marketplace katalog tabloları |
| 011 | sprint93_boost_vanity_oauth | Boost, vanity URL, OAuth bağlantıları |
| 012 | sprint94_channel_follows | Kanal takip sistemi |
| 013 | sprint95_server_events | Sunucu etkinlikleri tablosu |
| 014 | federation_peer_public_key | `federation_peers.publicKey` sütunu eklendi (ADR-0006 Faz 1) |
| 015 | server_federation_keys | Instance RSA key çifti tablosu (ADR-0006 Faz 1+2) |
| 024 | unified_inbox | Kalıcı mention/reply kimlikleri + GDM okundu imleci |
| 025 | saved_followup | Kullanıcıya özel, yalnız kimlik saklayan Saved / Follow-up kayıtları |
| 026 | presence_visibility | Presence visibility persistence |
| 027 | search_index_alignment | Search index/schema alignment |
| 028 | group_dm_search | Group DM search support |
| 029 | member_ban_column | Member ban persistence |
| 030 | poll_vote_change | Poll vote-change persistence |
| 031 | member_server_profile | Server-scoped member profile JSONB |
| 032 | podcast_channel_schema | Podcast runtime schema channel scope alignment |
| 033 | announcement_crosspost_persistence | Durable/idempotent announcement crosspost log |
| 034 | runtime_schema_contract_closure | Production-reachable runtime/schema contract closure |
| 035 | scheduled_dispatch_durability | Multi-node scheduled-message lease + idempotency |
| 036 | automod_alert_idempotency | AutoMod duplicate alert prevention |
| 037 | server_events_canonical_closure | Server-event clean/install schema closure |
| 038 | federation_delivery_claims | Multi-node ActivityPub retry lease ownership |
| 039 | message_super_reactions | Message super-reaction persistence contract |
| 040 | outgoing_webhook_schema_closure | Outgoing webhook runtime/BOOLEAN schema closure |
| 041 | scheduled_cancel_claim_safety | Scheduled cancel-vs-dispatch race safety |
| 042 | outgoing_webhook_durable_delivery | Bounded multi-node outgoing webhook retry queue |
| 057 | authentication_security_state | TOTP replay step, uint32 WebAuthn counter, token-version and SSO subject invariants |
| 058 | sso_issuer_binding | Issuer-scoped OIDC/SAML identities with quarantined legacy bindings |
| 059 | soundboard_library | Persistent server soundboard library and per-user state |
| 060 | message_and_member_cursor_indexes | Composite keyset indexes for deterministic message/member pagination |
| 061 | dm_delivery_idempotency | Durable client nonce deduplication for DM/GDM optimistic sends |
| 062 | thread_message_delivery_idempotency | Durable thread reply nonce deduplication |
| 063 | message_reports | Durable user reporting and moderator review lifecycle |
| 064 | saved_message_reminders | Durable saved-message reminder delivery |
| 065 | channel_read_positions | Monotonic user × channel read cursor |
| 066 | notification_watch_words | Server-scoped watch-word preferences |
| 067 | inbox_watch_attention | Distinct durable watch-word Inbox attention |
| 068 | user_presence_status | Persistent presence preference separate from live connectivity |
| 069 | message_stickers | Server-verified durable sticker message snapshots |
| 070 | marketplace_executable_bot | Admin-bound executable marketplace bot identity and install ownership |
| 071 | delete_cascade_fk_indexes | Referencing-column indexes so cascade deletes do not scan per deleted row (measured) |
| 072 | bot_install_granted_scopes | Consented scopes of marketplace bot installs; existing installs keep the base scope only |
| 073 | marketplace_seed_truthfulness | Built-in example listings declare only enforced bot scopes; unimplementable examples withdrawn |
| 074 | message_content_format | Channel message text stored as typed (RAW=1); existing rows stay LEGACY=0 and are decoded on read |
| 075 | user_locale | The language a person reads, so server-written push copy is not Turkish-only |
| 081 | portable_import_approval_ledger | One-use hashed approval primitives (unmounted) |
| 082 | portable_import_approval_grant_binding | Grant-set digest required for new approvals; legacy NULL grants cannot be claimed |
| 083 | portable_import_snapshot_replay_barrier | Per-destination signed snapshot replay ledger; UNIQUE key, same-transaction apply, FK CASCADE cleanup |
| 085 | message_report_evidence | P7 B5: report-time evidence snapshot on message reports; the message FK (CASCADE) is dropped so reports outlive a hard delete |
| 086 | channel_write_barrier | P7 D2: BEFORE INSERT/UPDATE kanal yazma bariyeri (messages, thread_messages, threads); süresi dolmuş/tombstone/kiracı uyumsuz kanala yazımı SQLSTATE BX001 ile reddeder |
| 087 | channel_expiry_worker_index | P7 D2 süre sonu işçisi için kısmi indeksler (süreli kanallar, bekleyen tombstone temizliği) |
| 088 | message_report_channel_retention | P7 D2 x B5: message_reports channel FK (CASCADE) dropped; reports and 085 evidence outlive channel expiry/deletion; down refuses while reports point at missing channels |
| 089 | channel_object_release_outbox | P7 D2: süresi dolan kanalın silinen satırlarındaki yükleme URL'leri aynı ifadede kalıcı kuyruğa yazılır; nesneler COMMIT sonrası kiralanmış, sınırlı, yeniden denemeli olarak bırakılır; down bekleyen iş varken reddeder |
| 090 | message_report_channel_visibility | P7 D2 x B5: message_reports."channelVisibility" ('open'/'restricted'/NULL) recorded when the channel is claimed or deleted; a gone 'open' channel's reports stay reviewable by server-level moderators, everything else ADMIN only; down drops it (fail-safe: ADMIN only) |
| 093 | message_report_thread_replies | P7 B5: nullable message_reports."threadId" (NULL: channel message; set: "messageId" is a reply in thread_messages) so thread replies are reportable with the same evidence, retention and moderators; catalog-only change; down refuses while thread-reply reports exist |
| 094 | account_erasure_author_indexes | Author indexes for account erasure on messages and thread_messages; 6M-row erasure 2.0-2.7 s to 0.16-0.20 s (measured) |
| 095 | channel_thread_final_admission | Final admission triggers for threads and thread_messages |
| 096 | voice_message_waveform | Nullable `voice_messages.waveform` (base64 amplitude bytes, P8-07) |
| 097 | job_fences | Durable per-resource fence (highest accepted token + owner) for leased jobs |
| 098 | dm_voice_messages | Nullable `dm_messages.voiceDuration` / `voiceWaveform` for DM voice notes |
| 106 | personal_data_requests | Personal-data access requests for information the portability export withholds (fixed categories/resolutions, one open request per person). 099–105 are described in their own file headers. |
| 107 | user_world_appearance | Nullable `users.worldAppearance` (JSONB): the account's avatar in the social world |
| 108 | account_sessions | `refresh_tokens.client`/`startedAt`, `sessionId` on push targets, `account_activity`: sessions one by one and recent security activity |
| 109 | e2ee_delivery | `e2ee_*`: devices, key packages, ordered log and invitations of end-to-end encrypted conversations; public keys and ciphertext only |
| 110 | moderation_appeals | `moderation_appeals`: one appeal for one ban, timeout or kick, with its end; index of `audit_logs` by the person concerned |
| 111 | admin_log_seal | `admin_logs.seq`/`seal`/`sealKey`: every administration action is sealed together with the one before it |
| 112 | platform_roles | `platform_roles` and `platform_role_grants`: roles on the whole installation; `users.isAdmin` stays and means owner |
| 113 | reaction_role_choices | `reaction_roles`: `exclusive` (one per message and person), `byPlatform` (made by the installation's staff); rules without a role are removed |
| 114 | audit_log_seal | `audit_logs.seq`/`seal`/`sealKey`, one chain for every community; `audit_log_cuts`: up to where old rows were let go, sealed |
| 115 | marketplace | `marketplace_*`: publishers, packages, signed versions, installations and reports |
| 116 | account_email_pending | `users.emailPending`: a new recovery address waits beside the verified one until its link is opened |
| 117 | sealed_totp_secret | `bridge_valid_totp_secret` also accepts the sealed form of an authenticator secret |
| 118 | bot_command_rules | The permission a community asks for before a command of a bot may be used, on top of what the bot asks for |
| 119 | channel_pages_tasks | Pages (notes, wiki) with their earlier versions, and tasks, of a channel |
| 120 | game_results | How the rounds of the ten games ended and who played them; rankings and achievements are counted from it |
| 121 | game_tournaments | Tournaments of the games: who takes part, their places by lot, and the rounds that decided a pairing |
| 122 | user_saved_look | Nullable `users.savedLook` (JSONB): the look of the interface that a person keeps in the account for their other devices |
| 123 | account_age | Nullable `users.adultOn` (DATE), `ageAssurance`, `ageDeclaredAt`: the age policy (server/lib/ageAssurance.ts); no birth date is kept |
| 124 | guardian_links | Parental controls: a teen links an adult guardian, whose locks (friends-only direct messages, no friend suggestions) hold until 18 (server/lib/guardians.ts) |
| 125 | feedback | Feedback to the operators: redacted text, diagnostics the person saw, the account only when they allow an answer (server/routes/feedback.ts) |
| 126 | feedback_replies | Answers to feedback the person allowed to be answered (support tickets); `seenAt`/`answeredAt` on feedback |

> 085 is taken by B5 #345 (`085_message_report_evidence`); D2 was renumbered to
> 086/087 so the two branches merge in either order. Every number must be unique
> (`tests/versioned-migrations.test.ts`). The two chains touch disjoint objects,
> so an upgraded database that applies 085 after 087 ends in the same schema.

## `_inline.ts` Dosyaları

Bazı migration'lar yanında bir `_inline.ts` dosyasına sahiptir (örn. `010_bot_marketplace_inline.ts`).
Bu dosyalar **bağımsız bir migration numarası değildir**; aynı numarayı paylaştıkları `.sql`
dosyasıyla birlikte aynı özellik setine aitler.

`_inline.ts` dosyaları şu amaçla kullanılır:
- `server/db/postgres/migrations.ts` içindeki `EXTRA_TABLES` dizisine spread edilecek TypeScript
  sabitleri tanımlar
- Uygulama startup'ında `runInlineMigrations()` tarafından çalıştırılır
- CLI migration araçlarıyla değil, Node.js `import` mekanizmasıyla yüklenir

**Ne zaman kullanılır:** Yeni bir tablo hem pgMigrate CLI'ı hem de uygulama startup'ı üzerinden
oluşturulabilecekse. Çoğu durumda yalnızca `.sql` yeterlidir.

## Rollback

Her migration için `rollback/` klasöründe `.down.sql` dosyası mevcuttur.
Migration 085 has a guarded, transactional rollback. Its mixed-version and
erasure behavior is documented in `docs/P7_MESSAGE_REPORT_EVIDENCE_ROLLOUT.md`.

## Yeni Migration Ekleme

1. `NNN_aciklayici_isim.sql` dosyası oluştur (sıradaki numara)
2. `rollback/NNN_aciklayici_isim.down.sql` rollback dosyası yaz
3. Gerekiyorsa `NNN_aciklayici_isim_inline.ts` TypeScript sabitleri ekle ve `migrations.ts`
   **başına** import et
4. Clean-install sahibi `db/postgres/schema.ts` ve startup upgrade sahibi `db/postgres/migrations.ts` ile hizala
5. `db/postgres/schema.sql` dosyasını canonical owner yapma; yalnız gerekiyorsa legacy/reference uyumu için güncelle
6. Bu README'deki Migration Listesi tablosunu güncelle
7. PR açmadan önce disposable PostgreSQL üzerinde migration/rollback doğrulaması çalıştır
