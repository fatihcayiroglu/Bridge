// server/lib/serverTemplate.ts
//
// A community from a template: from the list of the server (routes/serverTemplates.ts) or from a package of the
// marketplace (lib/marketplace). Both go through the same limits.

import type { Server as IOServer } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import { Channels, Messages, Servers } from '../db/repositories';
import { envSafeInt } from './envNumbers';
import { admitToServerRoom } from './serverRoom';

export interface TemplateChannel { name: string; type?: string; topic?: string }
export interface TemplateCategory { name: string; channels: TemplateChannel[] }


/**
 * ŞABLON KATEGORİ/KANAL YAPISINI SINIRLA VE KANONİK SÖZLEŞMEYE UYARLA.
 *
 * ── DÜZELTİLEN GERÇEK SORUN ───────────────────────────────────────────────
 * `name`/`icon`/`description`/`tags` alanları sınırlıydı (80/10/300/10) ama
 * GERÇEK KAYNAK YARATAN alan olan `categories` HİÇ sınırlanmıyordu:
 * `JSON.stringify(categories)` ham hâliyle saklanıyor, `/:id/apply` de onu
 * dolaşarak kanal başına bir satır açıyordu. Kimliği doğrulanmış herhangi bir
 * kullanıcı, tek bir POST ile 50.000 kanallı bir şablon oluşturup tek bir
 * POST ile uygulayarak sınırsız kaynak tüketimi tetikleyebilirdi. İki istek de
 * ayrı ayrı rate-limit'liydi ama HER BİRİ sınırsız iş yapıyordu.
 *
 * Ayrıca uygulama yolu kanonik kanal sözleşmesini ATLIYORDU
 * (`routes/servers/channels.ts`): tip beyaz listesi, ad normalizasyonu (32),
 * topic (100) ve kategori (32) sınırları uygulanmıyordu — şablon üzerinden
 * geçersiz `type` ve sınırsız uzunlukta ad yazılabiliyordu.
 *
 * Sınır UYDURULMADI: kanal üst sınırı, ürünün kanonik değeriyle aynıdır
 * (`MAX_CHANNELS_PER_SERVER`, varsayılan 500 — routes/servers/channels.ts).
 */
const TEMPLATE_CHANNEL_TYPES = new Set(['text', 'voice', 'announcement', 'forum', 'stage']);
const MAX_TEMPLATE_CATEGORIES = 50;

function maxTemplateChannels(): number {
  return envSafeInt('MAX_CHANNELS_PER_SERVER', 500, { min: 1, max: 100_000 });
}

export function sanitizeCategories(value: unknown): TemplateCategory[] {
  if (!Array.isArray(value)) return [];
  const cap = maxTemplateChannels();
  const out: TemplateCategory[] = [];
  let total = 0;

  for (const rawCat of value.slice(0, MAX_TEMPLATE_CATEGORIES)) {
    if (!rawCat || typeof rawCat !== 'object') continue;
    const cat = rawCat as Record<string, unknown>;
    const name = String(cat.name ?? '').trim().slice(0, 32);
    if (!name) continue;

    const channels: TemplateCategory['channels'] = [];
    const rawChannels = Array.isArray(cat.channels) ? cat.channels : [];

    for (const rawCh of rawChannels) {
      if (total >= cap) break;
      if (!rawCh || typeof rawCh !== 'object') continue;
      const ch = rawCh as Record<string, unknown>;

      // Kanonik ad normalizasyonu (channels.ts:179 ile aynı).
      const chName = String(ch.name ?? '').trim().toLowerCase()
        .replace(/[^a-z0-9\-_]/g, '-').slice(0, 32);
      if (!chName) continue;

      const type = String(ch.type ?? 'text');
      channels.push({
        name:  chName,
        type:  TEMPLATE_CHANNEL_TYPES.has(type) ? type : 'text',
        topic: String(ch.topic ?? '').trim().slice(0, 100),
      } as TemplateCategory['channels'][number]);
      total++;
    }

    out.push({ name, channels } as TemplateCategory);
    if (total >= cap) break;
  }
  return out;
}

export async function createServerFromTemplate(
  userId: string, serverName: string,
  template: { icon: string; description: string; tags: string | string[]; categories: TemplateCategory[] },
  io: IOServer,
) {
  const { categories } = template;
  // Sunucu oluştur
  const server = await Servers.create({
    _id:          uuidv4(),
    name:         serverName,
    icon:         template.icon,
    ownerId:      userId,
    description:  template.description,
    tags:         template.tags,
    discoverable: 0,
    createdAt:    Date.now(),
  });

  // Sahibi üye olarak ekle
  await Servers.addMember(userId, server._id, ['owner']);

  // Kategoriler ve kanalları oluştur
  let channelOrder = 0;
  // `entries()` hem sirayi hem de KESIN tanimli ogeyi verir; indeksli erisimin
  // `... | undefined` donmesi sorununu kokunden kaldirir.
  for (const [catIdx, cat] of categories.entries()) {

    let category;
    try {
      category = await Channels.insertCategory({
        _id:       uuidv4(),
        serverId:  server._id,
        name:      cat.name,
        position:  catIdx,
        collapsed: false,
        createdAt: Date.now(),
      });
    } catch {
      category = { _id: null, name: cat.name };
    }

    for (const ch of cat.channels) {
      await Channels.insert({
        _id:       uuidv4(),
        serverId:  server._id,
        name:      ch.name,
        type:      ch.type || 'text',
        topic:     ch.topic || '',
        category:  cat.name,
        categoryId: category?._id ?? null, // what both clients group by
        order:     channelOrder++,
        createdAt: Date.now(),
      });
    }
  }

  // Sistem mesajı: ilk text kanalına hoş geldin yaz
  const firstChannel = await Channels.findOneWhere({ serverId: server._id, type: 'text' });
  if (firstChannel) {
    await Messages.create({
      _id:         uuidv4(),
      channelId:   firstChannel._id,
      serverId:    server._id,
      userId:      'system',
      username:    'Bridge',
      displayName: 'Bridge',
      avatarColor: '#2d9cdb',
      content:     `🎉 ${serverName} şablondan oluşturuldu! ${template.icon} ${template.description}`,
      type:        'system',
      reactions:   '{}',
      createdAt:   Date.now(),
    });
  }

  await admitToServerRoom(io, userId, server._id);
  return server;
}
