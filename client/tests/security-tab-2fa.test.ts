// client/tests/security-tab-2fa.test.ts
//
// ════════════════════════════════════════════════════════════════════════════
// GUVENLIK TABI — 2FA AKISLARI VE GIZLILIK SOZLESMESI
// ════════════════════════════════════════════════════════════════════════════
// Sunucu 2FA'si bu programda sertlestirilmisti (hashli + TEK KULLANIMLIK yedek
// kodlar, atomik tuketim, sabit zamanli karsilastirma, devre disi birakmada
// GERCEK parola dogrulamasi). Ancak uretim istemcisinde hicbir yonetim yuzeyi
// YOKTU — kullanicinin 2FA'yi acmasinin yolu yoktu.
//
// ── EN KRITIK IKI IDDIA ─────────────────────────────────────────────────────
// 1. SUNUCU REDDETTIGINDE arayuz BASARI GOSTERMEZ. Yanlis parolayi "kapatildi"
//    diye gostermek, kullaniciya korumasinin kalktigini soylerken aslinda
//    acik birakmak demektir (ya da tersi) — dogrudan guvenlik yaniltmasi.
// 2. YEDEK KODLAR KALICI DEPOYA YAZILMAZ. localStorage/sessionStorage'a
//    dusen bir yedek kod, parolayi atlayan kalici bir anahtardir. Paylasilan
//    bilgisayarda cikis sonrasi da gorunmemelidir.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mount, unmount, flushSync } from 'svelte';
import SecurityTab from '../js/core/settings/tabs/SecurityTab.svelte';

const tokenKaydet = vi.hoisted(() => vi.fn());

// KANONİK SÖZLÜĞE DEVRET (reaktif sarmalayıcı yalnızca Svelte reaktifliği
// ekler; metin sahibi `i18n/index.ts`tir). Elle yazılmış çiftler yedek metni
// olmayan anahtarlarda ham anahtar döndürüyor ve `vars` yerleştirmesini
// düşürüyordu.
vi.mock('../js/core/i18n/reactive.svelte.ts', async () => {
  const real = await vi.importActual<typeof import('../js/core/i18n/index.ts')>('../js/core/i18n/index.ts');
  return { t: real.t, $t: real.t, localeTag: () => 'tr', localeTick: () => 0 };
});
vi.mock('../js/core/globals.ts', () => ({ getAPI: () => '' }));
// The accounts of this browser have tests of their own (accounts.test.ts).
vi.mock('../js/core/accounts.ts', () => ({ listAccounts: async () => ({ accounts: [], most: 5 }) }));
vi.mock('../js/core/auth-compat.ts', () => ({ saveToken: tokenKaydet }));

type Yanit = { ok: boolean; status: number; json: () => Promise<unknown> };
const cagrilar: Array<{ url: string; init?: RequestInit }> = [];
let yonlendir: (url: string, init?: RequestInit) => Yanit;

vi.mock('../js/core/api-fetch.ts', () => ({
  apiFetch: async (url: string, init?: RequestInit) => {
    cagrilar.push({ url, init });
    return yonlendir(url, init);
  },
}));

const yanit = (durum: number, govde: unknown): Yanit =>
  ({ ok: durum >= 200 && durum < 300, status: durum, json: async () => govde });

let instance: ReturnType<typeof mount> | null = null;
let host: HTMLDivElement;

const sahteStore = {
  subscribe: () => () => {}, save: async () => true, setTab: () => {},
} as never;

const el = (testid: string) => host.querySelector(`[data-testid="${testid}"]`) as HTMLElement | null;
const yaz = (testid: string, deger: string) => {
  const input = el(testid) as HTMLInputElement;
  input.value = deger;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
};
const tikla = (testid: string) => { (el(testid) as HTMLElement).click(); flushSync(); };
/** Mikrotask kuyrugunu bosaltir — bilesen `await` zincirlerini tamamlasin. */
// Mikrotask kuyrugunu bosaltirken HER adimda flushSync yapilir. Ilk yazimda
// once tum mikrotasklar beklenip SONRA tek bir flushSync cagriliyordu; o
// sirada bilesen bazi yollarda 'yukleniyor' asamasinda takili kaliyor ve test
// "hata gosterilmedi" sanip dusuyordu — kusur olcumdeydi, uründe degil.
const bekle = async () => {
  for (let i = 0; i < 12; i++) { await Promise.resolve(); flushSync(); }
};

async function kur(durum: unknown = { enabled: false, backupRemaining: 0 }) {
  yonlendir = (url) => (url.includes('/status') ? yanit(200, durum) : yanit(200, {}));
  host = document.createElement('div');
  document.body.appendChild(host);
  instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
  await bekle();
}

beforeEach(() => {
  cagrilar.length = 0;
  tokenKaydet.mockClear();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  if (instance) unmount(instance);
  instance = null;
  host?.remove();
});

// ════════════════════════════════════════════════════════════════════════════
describe('durum gosterimi', () => {
  it('2FA KAPALIYKEN acma dugmesi gosterilir', async () => {
    await kur({ enabled: false, backupRemaining: 0 });
    expect(el('sec-state')?.textContent).toContain('kapalı');
    expect(el('sec-enable')).not.toBeNull();
  });

  it('2FA ACIKKEN kalan yedek kod sayisi gosterilir', async () => {
    await kur({ enabled: true, backupRemaining: 7 });
    expect(el('sec-state')?.textContent).toContain('açık');
    expect(el('sec-remaining')?.textContent).toContain('7');
    expect(el('sec-enable')).toBeNull();
  });

  it('durum alinamazsa HATA gosterilir, sessizce gecilmez', async () => {
    yonlendir = () => yanit(500, { error: 'boom' });
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
    expect(el('sec-error')?.textContent).toBe('Durum alınamadı.');
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('etkinlestirme akisi', () => {
  it('kurulum QR ve ELLE anahtari gosterir', async () => {
    await kur();
    yonlendir = () => yanit(200, { secret: 'GIZLIANAHTAR', qrCode: 'data:image/png;base64,AAA' });
    tikla('sec-enable');
    await bekle();
    expect(el('sec-secret')?.textContent).toBe('GIZLIANAHTAR');
    expect((el('sec-qr') as HTMLImageElement).src).toContain('data:image/png');
  });

  it('DOGRU kod yedek kodlari gosterir ve durumu ACIK yapar', async () => {
    await kur();
    yonlendir = () => yanit(200, { secret: 'S', qrCode: 'data:,' });
    tikla('sec-enable'); await bekle();

    yonlendir = () => yanit(200, { ok: true, backupCodes: ['aaa11111', 'bbb22222'] });
    yaz('sec-code', '123456');
    tikla('sec-verify'); await bekle();

    expect(el('sec-codes')?.textContent).toContain('aaa11111');
    expect(el('sec-codes-warning')?.textContent).toContain('BİR kez');
  });

  it('YANLIS kod ASLA etkinlestirmez', async () => {
    // Guvenlik yaniltmasina karsi: basarisiz dogrulama "acik" gostermemeli.
    await kur();
    yonlendir = () => yanit(200, { secret: 'S', qrCode: 'data:,' });
    tikla('sec-enable'); await bekle();

    yonlendir = () => yanit(400, { error: 'Invalid code. Check your authenticator app.' });
    yaz('sec-code', '000000');
    tikla('sec-verify'); await bekle();

    expect(el('sec-error')?.textContent).toBe('Kod doğrulanamadı.');
    expect(el('sec-codes')).toBeNull();
    expect(el('sec-state')).toBeNull();       // hala kurulum asamasinda
  });

  it('BOS kod sunucuya GONDERILMEZ', async () => {
    await kur();
    yonlendir = () => yanit(200, { secret: 'S', qrCode: 'data:,' });
    tikla('sec-enable'); await bekle();
    const oncekiSayi = cagrilar.length;
    tikla('sec-verify'); await bekle();
    expect(cagrilar.length).toBe(oncekiSayi);
    expect(el('sec-error')?.textContent).toContain('kodunu girin');
  });

  it('kod DOGRULAMA istegi kodu govdede tasir', async () => {
    await kur();
    yonlendir = () => yanit(200, { secret: 'S', qrCode: 'data:,' });
    tikla('sec-enable'); await bekle();
    yonlendir = () => yanit(200, { ok: true, backupCodes: ['x'] });
    yaz('sec-code', '654321');
    tikla('sec-verify'); await bekle();
    const dogrulama = cagrilar.find(c => c.url.includes('/verify'));
    expect(JSON.parse(String(dogrulama?.init?.body))).toEqual({ code: '654321' });
  });

  it('AG HATASI cokmez, mesaja donusur', async () => {
    await kur();
    yonlendir = () => { throw new Error('ağ yok'); };
    tikla('sec-enable'); await bekle();
    expect(el('sec-error')).not.toBeNull();
  });
});

// ════════════════════════════════════════════════════════════════════════════
describe('devre disi birakma', () => {
  async function acikKur() {
    await kur({ enabled: true, backupRemaining: 5 });
    tikla('sec-disable-start');
  }

  it('parola SUNUCUYA gonderilir', async () => {
    await acikKur();
    yonlendir = () => yanit(200, { ok: true });
    yaz('sec-password', 'parolam');
    tikla('sec-disable-confirm'); await bekle();
    const istek = cagrilar.find(c => c.url.includes('/disable'));
    expect(JSON.parse(String(istek?.init?.body))).toEqual({ password: 'parolam' });
  });

  it('YANLIS parola BASARI gibi gosterilmez', async () => {
    // Kullaniciya "kapatildi" demek ama sunucuda ACIK kalmasi (veya tersi)
    // dogrudan guvenlik yaniltmasidir.
    await acikKur();
    yonlendir = () => yanit(400, { error: 'Invalid credentials' });
    yaz('sec-password', 'yanlis');
    tikla('sec-disable-confirm'); await bekle();
    expect(el('sec-error')?.textContent).toBe('Şimdiki parola doğru değil.');
    expect(el('sec-disable-confirm')).not.toBeNull();   // hala onay asamasinda
  });

  it('BOS parola ile istek GONDERILMEZ', async () => {
    await acikKur();
    const oncekiSayi = cagrilar.length;
    tikla('sec-disable-confirm'); await bekle();
    expect(cagrilar.length).toBe(oncekiSayi);
  });

  it('BASARILI kapatma durumu KAPALI yapar', async () => {
    await acikKur();
    yonlendir = () => yanit(200, { ok: true });
    yaz('sec-password', 'dogru');
    tikla('sec-disable-confirm'); await bekle();
    expect(el('sec-state')?.textContent).toContain('kapalı');
    expect(el('sec-enable')).not.toBeNull();
  });

  it('VAZGEC parolayi temizler', async () => {
    await acikKur();
    yaz('sec-password', 'gizli');
    tikla('sec-disable-cancel');
    tikla('sec-disable-start');
    expect((el('sec-password') as HTMLInputElement).value).toBe('');
  });
});

// ════════════════════════════════════════════════════════════════════════════
// GIZLILIK
// ════════════════════════════════════════════════════════════════════════════
describe('yedek kod gizliligi', () => {
  async function kodlariGoster() {
    await kur();
    yonlendir = () => yanit(200, { secret: 'S', qrCode: 'data:,' });
    tikla('sec-enable'); await bekle();
    yonlendir = () => yanit(200, { ok: true, backupCodes: ['gizli-kod-1', 'gizli-kod-2'] });
    yaz('sec-code', '123456');
    tikla('sec-verify'); await bekle();
  }

  it('yedek kodlar KALICI DEPOYA yazilmaz', async () => {
    await kodlariGoster();
    const hepsi = JSON.stringify({
      local: { ...localStorage }, session: { ...sessionStorage },
    });
    expect(hepsi).not.toContain('gizli-kod-1');
    expect(hepsi).not.toContain('gizli-kod-2');
  });

  it('CIKIS yapilinca kodlar ekrandan KALKAR', async () => {
    // Paylasilan bilgisayar: sonraki kullanici onceki kullanicinin yedek
    // kodlarini gormemeli.
    await kodlariGoster();
    expect(el('sec-codes')).not.toBeNull();
    document.dispatchEvent(new CustomEvent('bridge:auth-logout'));
    flushSync();
    expect(el('sec-codes')).toBeNull();
  });

  it('"kaydettim" sonrasi kodlar ekrandan kalkar', async () => {
    await kodlariGoster();
    tikla('sec-codes-done');
    expect(el('sec-codes')).toBeNull();
    expect(el('sec-state')?.textContent).toContain('açık');
  });

  it('bilesen SOKULUNCA kodlar bellekte tutulmaz', async () => {
    await kodlariGoster();
    unmount(instance!);
    instance = null;
    expect(host.textContent ?? '').not.toContain('gizli-kod-1');
  });
});

describe('bozuk yanıtlar, ağ hataları ve yedek kod yenileme', () => {
  it('durum ağ hatasını ve JSON olmayan hata yanıtını güvenli mesaja dönüştürür', async () => {
    yonlendir = () => { throw new Error('offline'); };
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
    expect(el('sec-error')?.textContent).toContain('Sunucuya ulaşılamadı');

    unmount(instance!);
    instance = null;
    host.remove();
    yonlendir = () => ({
      ok: false, status: 502, json: async () => { throw new SyntaxError('html'); },
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
    expect(el('sec-error')?.textContent).toContain('Durum alınamadı');
  });

  it('yedek sayısı olmayan açık durumda sayı uydurmaz', async () => {
    await kur({ enabled: true, backupRemaining: '7' });
    expect(el('sec-state')?.textContent).toContain('açık');
    expect(el('sec-remaining')).toBeNull();
  });

  it('kurulum reddini gösterir ve eksik opsiyonel QR/secret alanlarıyla güvenli devam eder', async () => {
    await kur();
    yonlendir = () => yanit(400, {});
    tikla('sec-enable');
    await bekle();
    expect(el('sec-error')?.textContent).toContain('Kurulum başlatılamadı');

    yonlendir = () => yanit(200, {});
    tikla('sec-enable');
    await bekle();
    expect(el('sec-secret')?.textContent).toBe('');
    expect(el('sec-qr')).toBeNull();
  });

  it('verify tokenını kaydeder, bozuk backupCodes değerini kod listesi saymaz', async () => {
    await kur();
    yonlendir = () => yanit(200, { secret: 'S' });
    tikla('sec-enable');
    await bekle();
    yonlendir = () => yanit(200, { token: 'rotated', backupCodes: 'not-an-array' });
    yaz('sec-code', ' 123456 ');
    tikla('sec-verify');
    await bekle();

    expect(tokenKaydet).toHaveBeenCalledWith('rotated');
    expect(el('sec-codes')?.querySelectorAll('li')).toHaveLength(0);
  });

  it('verify ağ hatasını başarıya çevirmeden kurulum aşamasında kalır', async () => {
    await kur();
    yonlendir = () => yanit(200, { secret: 'S' });
    tikla('sec-enable');
    await bekle();
    yonlendir = () => { throw new Error('offline'); };
    yaz('sec-code', '123456');
    tikla('sec-verify');
    await bekle();

    expect(el('sec-error')?.textContent).toContain('Sunucuya ulaşılamadı');
    expect(el('sec-verify')).not.toBeNull();
  });

  it('yenilemede boş parolayı engeller, reddi gösterir ve başarıda yeni seti eskisinin üzerine yazar', async () => {
    await kur({ enabled: true, backupRemaining: 1 });
    tikla('sec-regen-start');
    const onceki = cagrilar.length;
    tikla('sec-regen-confirm');
    expect(cagrilar).toHaveLength(onceki);
    expect(el('sec-error')?.textContent).toContain('Parolanızı girin');

    yaz('sec-regen-password', 'gizli');
    yonlendir = () => yanit(403, {});
    tikla('sec-regen-confirm');
    await bekle();
    expect(el('sec-error')?.textContent).toContain('Yedek kodlar yenilenemedi');
    expect(el('sec-regen-confirm')).not.toBeNull();

    yonlendir = () => yanit(200, { backupCodes: ['yeni-1', 'yeni-2'] });
    tikla('sec-regen-confirm');
    await bekle();
    const istek = cagrilar.find(c => c.url.includes('/backup-codes/regenerate') && c.init?.body);
    expect(JSON.parse(String(istek?.init?.body))).toEqual({ password: 'gizli' });
    expect(el('sec-codes')?.textContent).toContain('yeni-2');
  });

  it('yenileme iptali parolayı temizler ve ağ hatası görünür kalır', async () => {
    await kur({ enabled: true, backupRemaining: 2 });
    tikla('sec-regen-start');
    yaz('sec-regen-password', 'sil-beni');
    tikla('sec-regen-cancel');
    tikla('sec-regen-start');
    expect((el('sec-regen-password') as HTMLInputElement).value).toBe('');

    yaz('sec-regen-password', 'parola');
    yonlendir = () => { throw new Error('offline'); };
    tikla('sec-regen-confirm');
    await bekle();
    expect(el('sec-error')?.textContent).toContain('Sunucuya ulaşılamadı');
  });

  it('disable ağ hatasında açık kalır ve sonraki tokenlı başarıyı kaydeder', async () => {
    await kur({ enabled: true, backupRemaining: 2 });
    tikla('sec-disable-start');
    yaz('sec-password', 'parola');
    yonlendir = () => { throw new Error('offline'); };
    tikla('sec-disable-confirm');
    await bekle();
    expect(el('sec-error')?.textContent).toContain('Sunucuya ulaşılamadı');
    expect(el('sec-disable-confirm')).not.toBeNull();

    yonlendir = () => yanit(200, { token: 'disabled-token' });
    tikla('sec-disable-confirm');
    await bekle();
    expect(tokenKaydet).toHaveBeenCalledWith('disabled-token');
    expect(el('sec-state')?.textContent).toContain('kapalı');
  });
});

// Final21 UX (U-01): hesap kurtarma e-postası. Sunucu şifre sıfırlamayı destekliyordu ama
// kullanıcının e-posta ekleyebileceği hiçbir yer yoktu; sıfırlama kimseye ulaşamıyordu.
describe('kurtarma e-postası', () => {
  async function kurEposta(me: unknown, add: Yanit = yanit(200, { ok: true })) {
    yonlendir = (url) => {
      if (url.includes('/status')) return yanit(200, { enabled: false, backupRemaining: 0 });
      if (url.endsWith('/api/me')) return yanit(200, me);
      if (url.includes('/api/email/add') || url.includes('/api/email/resend')) return add;
      return yanit(200, {});
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
  }

  it('adres yoksa yalnız giriş alanı; kayıtlı ve doğrulanmışsa "Doğrulandı"', async () => {
    await kurEposta({});
    expect(el('sec-recovery')).toBeTruthy();
    expect(el('sec-recovery-state')).toBeNull();
    unmount(instance!); instance = null; host.remove();
    await kurEposta({ email: 'ben@example.test', emailVerified: true });
    expect(el('sec-recovery-state')!.textContent).toMatch(/ben@example\.test Doğrulandı/);
    expect(el('sec-recovery-resend')).toBeNull();
  });

  it('kaydet: adresi gönderir, "bekleniyor" durumuna geçer, yeniden gönder sunar', async () => {
    const me: Record<string, unknown> = {};
    await kurEposta(me);
    me.emailPending = 'ben@example.test';
    yaz('sec-recovery-input', '  Ben@Example.test ');
    tikla('sec-recovery-save');
    await bekle();
    const istek = cagrilar.find((c) => c.url.endsWith('/api/email/add'))!;
    expect(JSON.parse(String(istek.init?.body))).toEqual({ email: 'Ben@Example.test' });
    expect(el('sec-recovery-message')!.textContent).toMatch(/gönderildi/);
    expect(el('sec-recovery-waiting')!.textContent).toMatch(/ben@example\.test — Doğrulama bekleniyor/);
    tikla('sec-recovery-resend');
    await bekle();
    expect(cagrilar.some((c) => c.url.endsWith('/api/email/resend'))).toBe(true);
  });

  it('yeni adres doğrulanana dek eskisi geçerli kalır ve ikisi de görünür', async () => {
    await kurEposta({ email: 'eski@example.test', emailVerified: true, emailPending: 'yeni@example.test' });
    expect(el('sec-recovery-state')!.textContent).toMatch(/eski@example\.test Doğrulandı/);
    expect(el('sec-recovery-waiting')!.textContent).toMatch(/yeni@example\.test.*eski adres geçerli/);
  });

  it('geçersiz adres sunucuya gitmez; Enter da kaydeder', async () => {
    await kurEposta({});
    yaz('sec-recovery-input', 'adres-değil');
    (el('sec-recovery-input') as HTMLInputElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await bekle();
    expect(cagrilar.some((c) => c.url.includes('/api/email/add'))).toBe(false);
    expect(el('sec-recovery-error')!.textContent).toMatch(/geçerli bir e-posta/i);
  });

  it('sunucu reddi ve hız sınırı ürün diliyle gösterilir (ham gövde yansıtılmaz)', async () => {
    await kurEposta({}, yanit(400, { error: 'This email is already used by another account' }));
    yaz('sec-recovery-input', 'baskasi@example.test');
    tikla('sec-recovery-save');
    await bekle();
    expect(el('sec-recovery-error')!.textContent).toBe('Bu adres kaydedilemedi.');
    unmount(instance!); instance = null; host.remove();
    await kurEposta({}, yanit(429, {}));
    yaz('sec-recovery-input', 'ben@example.test');
    tikla('sec-recovery-save');
    await bekle();
    expect(el('sec-recovery-error')!.textContent).toMatch(/Çok fazla deneme/);
  });
});

describe('oturumlar', () => {
  const laptop = { id: 's1', client: 'firefox/linux', startedAt: 1, usedAt: 2, current: true };
  const phone = { id: 's 2', client: 'desktop/windows', startedAt: 1, usedAt: 2, current: false };
  let open: unknown[];
  let refuse: boolean;

  async function openTab() {
    open = [laptop, phone];
    refuse = false;
    yonlendir = (url, init) => {
      if (!url.includes('/api/me/sessions')) return yanit(200, { enabled: false });
      if (init?.method !== 'DELETE') {
        return yanit(200, { sessions: open, activity: [{ kind: 'sign_in', client: null, createdAt: 3 }, { kind: 'from_the_future', client: null, createdAt: 4 }] });
      }
      if (refuse) return yanit(500, { error: 'internal detail' });
      open = [laptop];
      return yanit(200, {});
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
  }

  it('tek tek görünür; kendi oturumunun kapatma düğmesi yoktur ve bilinmeyen olay gösterilmez', async () => {
    await openTab();
    const text = el('sec-session-list')!.textContent!;
    expect(text).toMatch(/Firefox · Linux/);
    expect(text).toMatch(/Bridge masaüstü · Windows/);
    expect(host.querySelectorAll('[data-testid="sec-session-end"]')).toHaveLength(1);
    expect(el('sec-activity')!.querySelectorAll('li')).toHaveLength(1);
    expect(el('sec-activity')!.textContent).toMatch(/Giriş yapıldı/);
  });

  it('kapatılan oturum ancak sunucu onaylayınca listeden düşer', async () => {
    await openTab();
    refuse = true;
    // İlk basış yalnızca sorar; vazgeçilirse hiçbir şey gönderilmez.
    tikla('sec-session-end');
    await bekle();
    expect(el('sec-session-end')!.textContent).toMatch(/Onayla/);
    tikla('sec-session-end-cancel');
    await bekle();
    expect(cagrilar.filter((c) => c.init?.method === 'DELETE')).toHaveLength(0);
    tikla('sec-session-end');
    await bekle();
    tikla('sec-session-end');
    await bekle();
    expect(el('sec-sessions-error')!.textContent).not.toMatch(/internal detail/);
    expect(el('sec-session-end')).not.toBeNull();
    refuse = false;
    tikla('sec-session-end');
    await bekle();
    tikla('sec-session-end');
    await bekle();
    const last = cagrilar.filter((c) => c.init?.method === 'DELETE').at(-1)!;
    expect(last.url).toBe('/api/me/sessions/s%202');
    expect(el('sec-session-end')).toBeNull();
    expect(el('sec-sessions-end-others')).toBeNull();
    expect(el('sec-sessions-said')!.textContent).toMatch(/parolanı da değiştir/);
  });

  it('kapatılan oturum, yeni liste gelmese de hemen kaybolur', async () => {
    await openTab();
    const before = yonlendir;
    yonlendir = (url, init) => {
      if (init?.method === 'DELETE') return yanit(200, {});
      if (url.includes('/api/me/sessions')) throw new Error('ağ yok');
      return before(url, init);
    };
    tikla('sec-session-end');
    await bekle();
    tikla('sec-session-end');
    await bekle();
    expect(el('sec-session-list')!.querySelectorAll('li')).toHaveLength(1);
  });

  it('liste okunamazsa bunu söyler ve yeniden denenebilir', async () => {
    let down = true;
    await openWith(() => (down ? yanit(429, {}) : yanit(200, { sessions: [laptop], activity: [] })));
    expect(el('sec-sessions-failed')!.getAttribute('role')).toBe('alert');
    expect(el('sec-session-list')).toBeNull();
    down = false;
    tikla('sec-sessions-retry');
    await bekle();
    expect(el('sec-sessions-failed')).toBeNull();
    expect(el('sec-session-list')!.querySelectorAll('li')).toHaveLength(1);
  });

  it('açık sayfa uyarıyı kendisi söyler ve listeyi yeniler', async () => {
    await openTab();
    const reads = () => cagrilar.filter((c) => c.url.endsWith('/api/me/sessions') && !c.init?.method).length;
    const before = reads();
    document.dispatchEvent(new CustomEvent('bridge:account-notice', { detail: { kind: 'sign_in_new', client: 'firefox/linux' } }));
    await bekle();
    expect(el('sec-sessions-notice')!.textContent).toContain('Firefox · Linux');
    expect(reads()).toBe(before + 1);
  });

  it('uzun liste önce kısadır; kullanılan oturum hep görünür', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `s${i}`, client: 'chrome/windows', startedAt: 1, usedAt: i + 1, current: i === 0 }));
    await openWith(() => yanit(200, { sessions: many, activity: [] }));
    const rows = () => el('sec-session-list')!.querySelectorAll('li');
    expect(rows()).toHaveLength(6);
    expect(rows()[0]!.textContent).toMatch(/Bu oturum/);
    tikla('sec-sessions-all');
    await bekle();
    expect(rows()).toHaveLength(40);
    expect(el('sec-sessions-all')).toBeNull();
  });

  async function openWith(sessions: () => Yanit) {
    yonlendir = (url) => (url.includes('/api/me/sessions') ? sessions() : yanit(200, { enabled: false }));
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
  }

  it('sunucu söylemezse ya da tuhaf bir şey söylerse liste yoktur, sekme çalışmayı sürdürür', async () => {
    const answers: Array<() => Yanit> = [
      () => yanit(500, {}), () => yanit(200, { sessions: 'yok', activity: {} }), () => { throw new Error('ağ yok'); },
    ];
    for (const answer of answers) {
      await openWith(answer);
      expect(el('sec-session-list')).toBeNull();
      expect(el('sec-activity')).toBeNull();
      expect(host.querySelectorAll('.ui-card').length).toBeGreaterThan(0);
      unmount(instance!);
      instance = null;
      host.remove();
    }
  });

  it('adını ya da zamanını bilmediği oturumu uydurmaz', async () => {
    await openWith(() => yanit(200, { sessions: [
      { id: 'a', client: null, startedAt: null, usedAt: null, current: false },
      { id: 'b', client: 'yeni-uygulama/yeni-sistem', startedAt: 1, usedAt: 2, current: false },
      { id: 'c', client: 'safari', startedAt: 1, usedAt: 2, current: true },
    ], activity: [] }));
    const rows = [...el('sec-session-list')!.querySelectorAll('li')].map((row) => row.textContent!);
    // The one in use comes first, then as they were last used.
    expect(rows[2]).toMatch(/Bilinmeyen uygulama/);
    expect(rows[2]).toMatch(/Açılış: — · Son kullanım: —/);
    expect(rows[1]).toMatch(/Bilinmeyen uygulama/);
    expect(rows[1]).not.toMatch(/yeni-/);
    expect(rows[0]).toMatch(/Safari/);
    expect(rows[0]).not.toMatch(/Safari ·/);
  });

  it('her güvenlik olayının bir adı vardır', async () => {
    const kinds = ['sign_in', 'session_ended', 'other_sessions_ended', 'signed_out_everywhere', 'password_changed', 'password_removed',
      'two_factor_on', 'two_factor_off', 'backup_codes_new', 'passkey_added', 'passkey_removed',
      'recovery_email_changed', 'sign_in_new', 'token_reuse', 'many_failed_sign_ins', 'password_leaked', 'device_paired'];
    await openWith(() => yanit(200, { sessions: [], activity: kinds.map((kind) => ({ kind, client: 'edge/windows', createdAt: 5 })) }));
    tikla('sec-activity-more');
    await bekle();
    const rows = [...el('sec-activity')!.querySelectorAll('li')].map((row) => row.textContent!);
    expect(new Set(rows).size).toBe(kinds.length);
    for (const row of rows) {
      expect(row).toMatch(/Edge · Windows/);
      expect(row).not.toMatch(/_/);
    }
  });

  it('ikinci tıklama aynı oturumu bir daha kapatmaya çalışmaz; önceden kapanmış oturum hata değildir', async () => {
    await openTab();
    const before = yonlendir;
    yonlendir = (url, init) => {
      if (init?.method !== 'DELETE') return before(url, init);
      open = [laptop];
      return yanit(404, {});
    };
    const button = el('sec-session-end')!;
    button.click();
    flushSync();
    button.click();
    button.click();
    await bekle();
    expect(cagrilar.filter((c) => c.init?.method === 'DELETE' && c.url.endsWith('s%202'))).toHaveLength(1);
    expect(el('sec-sessions-error')).toBeNull();
    expect(el('sec-session-end')).toBeNull();
  });

  it('diğerleri birlikte, ancak onaylanınca kapatılır; vazgeçilebilir', async () => {
    await openTab();
    const asked = () => cagrilar.some((c) => c.init?.method === 'DELETE');
    tikla('sec-sessions-end-others');
    await bekle();
    expect(asked()).toBe(false);
    tikla('sec-sessions-end-others-cancel');
    await bekle();
    expect(el('sec-sessions-end-others')!.textContent!.trim()).toBe('Diğer oturumları kapat');
    tikla('sec-sessions-end-others');
    await bekle();
    tikla('sec-sessions-end-others');
    await bekle();
    expect(el('sec-sessions-said')!.textContent).toBe('Diğer oturumlar kapatıldı.');
    expect(cagrilar.some((c) => c.init?.method === 'DELETE' && c.url === '/api/me/sessions')).toBe(true);
    expect(el('sec-session-end')).toBeNull();
  });
});

describe('eskiyen iletiler', () => {
  it('hesap başka yerde değişince önceki iletiler kalkar ve yeni durum görünür', async () => {
    await kur();
    let me: Record<string, unknown> = { username: 'ayse', hasPassword: true, email: 'a@b.co', emailVerified: false };
    yonlendir = (url) => {
      if (url.endsWith('/api/me')) return yanit(200, me);
      if (url.endsWith('/password/remove')) return yanit(409, { code: 'SECOND_WAY_NEEDED' });
      return url.includes('/status') ? yanit(200, { enabled: false }) : yanit(200, {});
    };
    const lookAgain = async () => { document.dispatchEvent(new Event('visibilitychange')); await bekle(); };
    await lookAgain();
    tikla('sec-recovery-resend'); await bekle();
    expect(el('sec-recovery-message')).toBeTruthy();
    tikla('sec-password-remove'); tikla('sec-password-remove'); await bekle();
    expect(el('sec-password-said')).toBeTruthy();
    // Nothing changed: what was said is still true.
    await lookAgain();
    expect(el('sec-password-said')).toBeTruthy();
    // The link was opened in another tab.
    me = { ...me, emailVerified: true };
    await lookAgain();
    expect(el('sec-recovery-state')!.textContent).toContain('a@b.co');
    expect(el('sec-recovery-message')).toBeNull();
    expect(el('sec-password-said')).toBeNull();
    // And the password was taken away on another device.
    me = { ...me, hasPassword: false };
    await lookAgain();
    expect(el('sec-password-remove')).toBeNull();
  });
});

// An account that signs in through a company has no password: there a code of the app turns 2FA off, and too many tries
// are said as such.
describe('hesap parolasız ve sunucu yavaşlatınca', () => {
  async function kurParolasiz(cevap: () => Yanit) {
    yonlendir = (url) => {
      if (url.includes('/status')) return yanit(200, { enabled: true, backupRemaining: 3 });
      if (url.endsWith('/api/me')) return yanit(200, { username: 'ayse', hasPassword: false, email: 'a@b.co', emailVerified: false });
      return cevap();
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
  }

  it('kapatmak için uygulamanın kodunu ister ve boşluksuz gönderir', async () => {
    await kurParolasiz(() => yanit(400, {}));
    tikla('sec-disable-start');
    tikla('sec-disable-confirm'); await bekle();
    expect(el('sec-error')?.textContent).toBeTruthy();
    yaz('sec-off-code', '123 456');
    tikla('sec-disable-confirm'); await bekle();
    const istek = cagrilar.find((c) => c.init?.method === 'DELETE');
    expect(JSON.parse(String(istek?.init?.body))).toEqual({ code: '123456' });
    expect(el('sec-disable-confirm')).not.toBeNull();
  });

  it('kodları parolasız yeniler', async () => {
    await kurParolasiz(() => yanit(200, { backupCodes: ['k-1'], token: 'yeni-token' }));
    tikla('sec-regen-start');
    tikla('sec-regen-confirm'); await bekle();
    const istek = cagrilar.find((c) => c.url.includes('/backup-codes/regenerate'));
    expect(JSON.parse(String(istek?.init?.body))).toEqual({});
    expect(tokenKaydet).toHaveBeenCalledWith('yeni-token');
    expect(el('sec-codes')?.textContent).toContain('k-1');
  });

  it('çok fazla deneme kendi sözüyle söylenir', async () => {
    await kur({ enabled: true, backupRemaining: 2 });
    tikla('sec-disable-start');
    yaz('sec-password', 'parola');
    yonlendir = () => yanit(429, {});
    tikla('sec-disable-confirm'); await bekle();
    const cok = el('sec-error')?.textContent;
    expect(cok).toBeTruthy();
    tikla('sec-disable-cancel');
    tikla('sec-regen-start');
    yaz('sec-regen-password', 'parola');
    tikla('sec-regen-confirm'); await bekle();
    expect(el('sec-error')?.textContent).toBe(cok);
    yonlendir = () => yanit(500, {});
    tikla('sec-regen-confirm'); await bekle();
    expect(el('sec-error')?.textContent).not.toBe(cok);
  });
});

describe('güvenilir cihazlar (D10-04-12)', () => {
  type S = { id: string; client: string; startedAt: number; usedAt: number; current: boolean; trusted?: boolean; name?: string | null; trustedAt?: number | null };
  let open: S[];
  let refuseProof: boolean;
  /** A status the next writes answer with, to see what is said when the server cannot. */
  let failWith: number | null;
  async function openTab(sessions: S[]) {
    open = sessions;
    refuseProof = false;
    failWith = null;
    yonlendir = (url, init) => {
      if (!url.includes('/api/me/sessions')) return yanit(200, { enabled: false });
      if (failWith !== null && init?.method && init.method !== 'GET') return yanit(failWith, { error: 'x' });
      const trust = url.match(/\/api\/me\/sessions\/([^/?]+)\/trust$/);
      if (trust && init?.method === 'PUT') {
        if (refuseProof) return yanit(403, { error: 'STEP_UP_REQUIRED' });
        const { name } = JSON.parse(String(init.body)) as { name: string | null };
        if (name && name.length > 40) return yanit(400, { error: 'name' });
        open = open.map((s) => (s.id === decodeURIComponent(trust[1]!) ? { ...s, trusted: true, name, trustedAt: 9 } : s));
        return yanit(200, { family: trust[1], name, trustedAt: 9 });
      }
      if (trust && init?.method === 'DELETE') {
        open = open.map((s) => (s.id === decodeURIComponent(trust[1]!) ? { ...s, trusted: false, name: null, trustedAt: null } : s));
        return yanit(200, { ok: true, had: true });
      }
      if (init?.method === 'DELETE' && url.endsWith('?untrusted=1')) {
        open = open.filter((s) => s.current || s.trusted);
        return yanit(200, { ended: 1 });
      }
      return yanit(200, { sessions: open, activity: [{ kind: 'session_trusted', client: 'firefox/linux', createdAt: 5 }] });
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    instance = mount(SecurityTab, { target: host, props: { store: sahteStore } });
    await bekle();
  }
  const here: S = { id: 'h', client: 'firefox/linux', startedAt: 1, usedAt: 3, current: true };
  const laptop: S = { id: 'l 1', client: 'desktop/windows', startedAt: 1, usedAt: 2, current: false };
  const strange: S = { id: 'x', client: 'chrome/android', startedAt: 1, usedAt: 1, current: false };

  it('işaretler; adı gösterir, ad kurallarına uymayanı göndermez, kanıt verilmezse hiçbir şey değişmez', async () => {
    await openTab([here, laptop, strange]);
    expect(host.querySelectorAll('[data-testid="sec-session-mark"]')).toHaveLength(3);
    expect(el('sec-sessions-end-untrusted')).toBeNull();
    const marks = [...host.querySelectorAll<HTMLElement>('[data-testid="sec-session-mark"]')];
    marks[1]!.click(); flushSync();
    yaz('sec-session-name', 'x'.repeat(41));
    expect((el('sec-session-name-save') as HTMLButtonElement).disabled).toBe(true);
    yaz('sec-session-name', 'iş\u200bbilgisayarı');
    expect((el('sec-session-name-save') as HTMLButtonElement).disabled).toBe(true);
    refuseProof = true;
    yaz('sec-session-name', '  İş bilgisayarım ');
    tikla('sec-session-name-save'); await bekle();
    expect(host.querySelectorAll('[data-testid="sec-session-trusted"]')).toHaveLength(0);
    refuseProof = false;
    tikla('sec-session-name-save'); await bekle();
    const put = cagrilar.filter((c) => c.init?.method === 'PUT').at(-1)!;
    expect(put.url).toBe('/api/me/sessions/l%201/trust');
    expect(JSON.parse(String(put.init!.body))).toEqual({ name: 'İş bilgisayarım' });
    expect(el('sec-session-list')!.textContent).toMatch(/İş bilgisayarım/);
    expect(host.querySelectorAll('[data-testid="sec-session-trusted"]')).toHaveLength(1);
    expect(el('sec-sessions-said')!.textContent).toMatch(/bildirildi/);
    // The activity says a device was marked, and asks for a look.
    expect(el('sec-activity')!.textContent).toMatch(/cihazın olarak işaretlendi/);
  });

  it('cihaz olmayan oturumları iki adımda kapatır, sorana dokunmaz; işaret kanıtsız kaldırılır', async () => {
    await openTab([here, { ...laptop, trusted: true, name: null, trustedAt: 4 }, strange]);
    tikla('sec-sessions-end-untrusted');
    expect(el('sec-sessions-end-untrusted')!.textContent).toMatch(/Onayla/);
    expect(cagrilar.filter((c) => c.init?.method === 'DELETE')).toHaveLength(0);
    tikla('sec-sessions-end-untrusted'); await bekle();
    expect(cagrilar.filter((c) => c.init?.method === 'DELETE').at(-1)!.url).toBe('/api/me/sessions?untrusted=1');
    expect(el('sec-session-list')!.querySelectorAll('li')).toHaveLength(2);
    expect(el('sec-sessions-end-untrusted')).toBeNull();
    tikla('sec-session-unmark'); await bekle();
    expect(cagrilar.filter((c) => c.init?.method === 'DELETE').at(-1)!.url).toBe('/api/me/sessions/l%201/trust');
    expect(host.querySelectorAll('[data-testid="sec-session-trusted"]')).toHaveLength(0);
  });

  it('a mark, an unmark or an ending the server cannot make is said, and nothing changes in the list', async () => {
    await openTab([here, { ...laptop, trusted: true, name: 'Ofis', trustedAt: 4 }, strange]);
    // A trusted device is shown by its own name, and its name can be changed.
    expect(el('sec-session-list')!.textContent).toMatch(/Ofis/);
    tikla('sec-session-rename');
    expect((el('sec-session-name') as HTMLInputElement).value).toBe('Ofis');
    failWith = 400;
    yaz('sec-session-name', 'Ev');
    tikla('sec-session-name-save'); await bekle();
    expect(el('sec-sessions-error')!.textContent).toMatch(/40/);
    expect(el('sec-session-name-form')).not.toBeNull();
    failWith = 500;
    tikla('sec-session-name-save'); await bekle();
    expect(el('sec-sessions-error')!.textContent).toMatch(/Değiştirilemedi/);
    tikla('sec-session-name-cancel');
    expect(el('sec-session-name-form')).toBeNull();
    tikla('sec-session-unmark'); await bekle();
    expect(el('sec-sessions-error')!.textContent).toMatch(/Değiştirilemedi/);
    expect(host.querySelectorAll('[data-testid="sec-session-trusted"]')).toHaveLength(1);
    tikla('sec-sessions-end-untrusted');
    tikla('sec-sessions-end-untrusted-cancel');
    expect(el('sec-sessions-end-untrusted')!.textContent).not.toMatch(/Onayla/);
    tikla('sec-sessions-end-untrusted');
    tikla('sec-sessions-end-untrusted'); await bekle();
    expect(el('sec-sessions-error')!.textContent).toMatch(/kapatılamadı/);
    expect(el('sec-session-list')!.querySelectorAll('li')).toHaveLength(3);
    // A session that has gone meanwhile (404) is marked as nothing, and the list is read again.
    failWith = 404;
    const before = cagrilar.length;
    [...host.querySelectorAll<HTMLElement>('[data-testid="sec-session-mark"]')].at(-1)!.click(); flushSync();
    tikla('sec-session-name-save'); await bekle();
    expect(el('sec-sessions-error')).toBeNull();
    expect(el('sec-session-name-form')).toBeNull();
    expect(cagrilar.slice(before).some((c) => !c.init?.method || c.init.method === 'GET')).toBe(true);
  });
});
