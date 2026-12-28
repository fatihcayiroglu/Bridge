// server/lib/accountDeletion.ts
//
// HESAP SİLMENİN TEK UYGULAYICISI (Final21 Faz 19)
//
// ════════════════════════════════════════════════════════════════════════════
// NEDEN AYRI BİR MODÜL
// ════════════════════════════════════════════════════════════════════════════
// Politika (`accountLifecycle.ts`) tek kaynaktı ama onu UYGULAYAN kod yalnızca kişinin kendi
// silme ucundaydı (`DELETE /api/account`). Yönetici silmesi (`DELETE /api/admin/users/:id`)
// politikayı HİÇ uygulamıyordu: yalnızca kanal mesajlarını ve üyelikleri siliyor, oturumu
// iptal edip `users` satırını siliyordu. Geride kalanlar (ölçüldü, bkz. p19-notes 19-10):
//   · sırlar: WebAuthn kayıtları, OAuth jetonları, push abonelikleri, ActivityPub özel anahtarı
//   · sosyal graf: arkadaşlıklar, engeller — karşı tarafta "hayalet arkadaş"
//   · DM, grup DM, konu ve sesli mesajlarda kişinin adı/avatarı, kimlik bağı KOPMADAN
//   · sahibi silinen sunucular/botlar/grup DM'ler SAHİPSİZ kalıyordu (sessiz öksüzleştirme)
//   · profil görselleri diskte
// Artık iki uç da BU modülü çağırır; politikanın iki ayrı uygulaması yoktur.

import { LIFECYCLE, TOMBSTONE_USER_ID } from './accountLifecycle';
import { prepareAuthorErasure, snapshotAssignments, type ErasurePlan } from './accountErasure';
import { releaseUnreferencedUploads, type ReleaseResult } from './uploadRelease';
import { invalidateChannelMessages } from './messageCache';

export type Queryable = {
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[]; rowCount?: number | null }>;
};
export type TransactionRunner = <T>(fn: (client: Queryable) => Promise<T>) => Promise<T>;

/** Tablo gerçekten var mı — eski/kısmi şemalarda sorgu patlamasın. */
export async function existingTables(p: Queryable): Promise<Set<string>> {
  const { rows } = await p.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public'`,
  );
  return new Set(rows.map(r => r.table_name));
}

export async function tableColumns(p: Queryable, table: string): Promise<Set<string>> {
  const { rows } = await p.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema='public' AND table_name=$1`, [table],
  );
  return new Set(rows.map(r => r.column_name));
}

/**
 * Columns that point at `users` through a foreign key. Such a column cannot take the tombstone id (there is no user
 * row of that name), so anonymizing it writes NULL, which its ON DELETE SET NULL already allows. Writing the
 * tombstone there made the whole erasure fail: anyone who had sent feedback, opened a tournament or a workflow, or
 * flipped a Labs switch could not delete their account.
 */
export async function userForeignKeyColumns(p: Queryable): Promise<Set<string>> {
  const { rows } = await p.query<{ t: string; c: string }>(
    `SELECT cl.relname AS t, a.attname AS c
       FROM pg_constraint k
       JOIN pg_class cl ON cl.oid = k.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace AND n.nspname = 'public'
       JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY(k.conkey)
      WHERE k.contype = 'f' AND k.confrelid = 'public.users'::regclass`,
  );
  return new Set((rows ?? []).map((r) => `${r.t}.${r.c}`));
}

export interface OwnershipBlocker { kind: string; id: string; name?: string; memberCount: number }

/** Silmeyi engelleyen sahiplikler — sessiz devir YERİNE açık engel. */
export async function ownershipBlockers(p: Queryable, userId: string): Promise<OwnershipBlocker[]> {
  const present = await existingTables(p);
  const blockers: OwnershipBlocker[] = [];

  if (present.has('servers') && present.has('members')) {
    const { rows } = await p.query<{ _id: string; name: string; cnt: string }>(
      `SELECT s._id, s.name, (SELECT count(*) FROM members m WHERE m."serverId" = s._id) AS cnt
         FROM servers s WHERE s."ownerId" = $1`, [userId]);
    for (const r of rows) {
      const members = parseInt(r.cnt, 10) || 0;
      // Yalnızca BAŞKA üyesi olan sunucular engeldir.
      if (members > 1) blockers.push({ kind: 'server', id: r._id, name: r.name, memberCount: members });
    }
  }

  if (present.has('group_dm_conversations') && present.has('group_dm_members')) {
    const { rows } = await p.query<{ _id: string; cnt: string }>(
      `SELECT g._id, (SELECT count(*) FROM group_dm_members m WHERE m."groupId" = g._id) AS cnt
         FROM group_dm_conversations g WHERE g."ownerId" = $1`, [userId]).catch(() => ({ rows: [] }));
    for (const r of rows) {
      const members = parseInt(r.cnt, 10) || 0;
      if (members > 1) blockers.push({ kind: 'group_dm', id: r._id, memberCount: members });
    }
  }

  return blockers;
}

export interface ErasureOptions {
  /**
   * Yönetici (moderasyon) silmesi: kişinin KANAL mesajları anonimleştirilmek yerine silinir.
   * Bu, yönetici ucunun Faz 19 öncesi davranışıdır ("kullanıcı ve mesajları"); geri kalan
   * her şey kişinin kendi silmesiyle BİREBİR aynı politikadan geçer.
   */
  purgeChannelMessages?: boolean;
}

/**
 * P10 (2026-12-09): a poll vote is the voter's id inside `polls.options[].votes`, which no column rule reaches,
 * so it outlived the erased account. Each such id becomes the tombstone: the vote stays counted (the result is
 * the community's) and no longer points at the person. Option order and every other field are kept.
 * $1 = erased user id, $2 = tombstone id.
 */
export const ANONYMIZE_POLL_VOTES_SQL = `UPDATE polls SET options = (
    SELECT jsonb_agg(CASE WHEN jsonb_typeof(o->'votes') = 'array'
      THEN jsonb_set(o, '{votes}', (
        SELECT coalesce(jsonb_agg(CASE WHEN v = to_jsonb($1::text) THEN to_jsonb($2::text) ELSE v END ORDER BY i), '[]'::jsonb)
        FROM jsonb_array_elements(o->'votes') WITH ORDINALITY AS votes(v, i)))
      ELSE o END ORDER BY n)
    FROM jsonb_array_elements(options) WITH ORDINALITY AS opts(o, n))
  WHERE jsonb_typeof(options) = 'array'
    AND EXISTS (SELECT 1 FROM jsonb_array_elements(options) o WHERE jsonb_typeof(o->'votes') = 'array' AND o->'votes' ? $1)`;

export interface ErasureResult {
  applied: Array<{ table: string; disposition: string; rows: number }>;
  plan: ErasurePlan;
}

/**
 * Politikayı TEK işlemde uygular. Sahiplik engelleri ÇAĞIRAN tarafından, bu çağrıdan
 * ÖNCE denetlenmiş olmalıdır (engel varken çağrılırsa tek-sahipli kayıtlar silinir).
 */
export async function eraseAccountData(
  p: Queryable, transaction: TransactionRunner, userId: string, options: ErasureOptions = {},
): Promise<ErasureResult> {
  const present = await existingTables(p);
  const pointsAtUsers = present.has('users') ? await userForeignKeyColumns(p) : new Set<string>();
  const applied: ErasureResult['applied'] = [];
  let plan: ErasurePlan = { assetUrls: [], channelIds: [], repliesScrubbed: 0 };

  await transaction(async (client: Queryable) => {
    // Serialize with report creation before touching messages or reports. A report
    // holds FOR SHARE on this row through its INSERT; erasure takes FOR UPDATE
    // first, then anonymizes every report before deleting the user. On a crash,
    // PostgreSQL rolls back the entire transaction and releases the row lock.
    const locked = await client.query(`SELECT _id FROM users WHERE _id = $1 FOR UPDATE`, [userId]);
    if (locked.rows.length !== 1) throw new Error('Account already erased');
    // Kişinin GÖRÜNÜMÜ (ad/avatar) kimlik bağıyla birlikte gider — satırlar hâlâ
    // `userId` ile bulunabilirken (lib/accountErasure.ts).
    plan = await prepareAuthorErasure(client, userId, present, (table) => tableColumns(p, table));

    if (options.purgeChannelMessages && present.has('messages')) {
      const r = await client.query(`DELETE FROM messages WHERE "userId" = $1`, [userId]);
      applied.push({ table: 'messages', disposition: 'PURGE_BY_ADMIN', rows: r.rowCount ?? 0 });
    }

    for (const rule of LIFECYCLE) {
      if (!present.has(rule.table)) continue;
      if (rule.disposition === 'RETAIN') continue;

      const cols = await tableColumns(p, rule.table);

      if (rule.disposition === 'TRANSFER_REQUIRED') {
        // Buraya gelindiyse engel YOK demektir: yalnızca kullanıcının
        // TEK BAŞINA sahibi olduğu kayıtlar kalmıştır; onlar silinir.
        for (const col of rule.columns) {
          if (!cols.has(col)) continue;
          const r = await client.query(
            `DELETE FROM "${rule.table}" WHERE "${col}" = $1`, [userId]);
          applied.push({ table: rule.table, disposition: 'DELETE_SOLE_OWNED', rows: r.rowCount ?? 0 });
        }
        continue;
      }

      for (const col of rule.columns) {
        if (!cols.has(col)) continue;
        if (rule.disposition === 'DELETE') {
          const r = await client.query(
            `DELETE FROM "${rule.table}" WHERE "${col}" = $1`, [userId]);
          applied.push({ table: rule.table, disposition: 'DELETE', rows: r.rowCount ?? 0 });
        } else {
          // ANONYMIZE — satır kalır, kimlik bağı kopar. Yazarın ad/avatar anlık
          // görüntüsü AYNI UPDATE'te boşaltılır (ek tablo taraması yok).
          const snapshot = snapshotAssignments(rule.table, col, cols, 3);
          const r = await client.query(
            `UPDATE "${rule.table}" SET "${col}" = $2${snapshot.sql} WHERE "${col}" = $1`,
            [userId, pointsAtUsers.has(`${rule.table}.${col}`) ? null : TOMBSTONE_USER_ID, ...snapshot.params]);
          applied.push({ table: rule.table, disposition: 'ANONYMIZE', rows: r.rowCount ?? 0 });
        }
      }
    }

    if (present.has('polls') && (await tableColumns(p, 'polls')).has('options')) {
      const r = await client.query(ANONYMIZE_POLL_VOTES_SQL, [userId, TOMBSTONE_USER_ID]);
      applied.push({ table: 'polls', disposition: 'ANONYMIZE_VOTES', rows: r.rowCount ?? 0 });
    }

    // Son adım: kimlik satırının kendisi.
    await client.query(`DELETE FROM users WHERE _id = $1`, [userId]);
  });

  return { applied, plan };
}

/**
 * İşlem TAMAMLANDIKTAN sonra: kişinin artık hiçbir kaydın başvurmadığı profil görsellerini
 * bırakır ve mesaj önbelleğini düşürür. Dosya bırakılamazsa silme GERİ ALINMAZ.
 */
export async function releaseAfterErasure(
  p: Queryable, plan: ErasurePlan, onAssetError: (url: string, err: unknown) => void,
): Promise<ReleaseResult> {
  const assets = await releaseUnreferencedUploads(p, plan.assetUrls, onAssetError);
  await Promise.all(plan.channelIds.map(channelId => invalidateChannelMessages(channelId)));
  return assets;
}
