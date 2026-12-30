<!-- client/js/core/settings/tabs/SecurityTab.svelte -->
<!--
  ══════════════════════════════════════════════════════════════════════════
  GUVENLIK — IKI ADIMLI DOGRULAMA (2FA)
  ══════════════════════════════════════════════════════════════════════════
  NEDEN BU DOSYA VAR
  ──────────────────────────────────────────────────────────────────────────
  Sunucu tarafi 2FA tamamen hazir ve sertlestirilmisti (TOTP, HASHLI ve
  TEK KULLANIMLIK yedek kodlar, atomik tuketim, sabit zamanli karsilastirma,
  devre disi birakmada GERCEK parola dogrulamasi). Ancak URETIM ISTEMCISINDE
  hicbir yonetim yuzeyi YOKTU: kullanicinin 2FA'yi acmasinin yolu yoktu.
  Ulasilabilirlik olcumu bunu ortaya cikardi — `js/twoFactor.ts` hicbir giris
  noktasindan import edilmiyordu.

  Eski dosya OLDUGU GIBI baglanmadi; yetenek KANONIK Settings mimarisine
  yeniden yazildi. Tek sahip, ikinci bir guvenlik mimarisi yok.

  ── GUVENLIK DURUSU ───────────────────────────────────────────────────────
  Bu arayuz HICBIR guvenlik karari VERMEZ. Tum kararlar sunucuda kalir:
    * devre disi birakma parolayi SUNUCUDA dogrular
    * yedek kodlar sunucuda hashlenir ve tek kullanimliktir
    * kodlarin gecerliligi yalnizca sunucuda belirlenir
  Istemci yalnizca sunucunun soyledigini gosterir.

  ── YEDEK KOD GIZLILIGI ───────────────────────────────────────────────────
  Yedek kodlar YALNIZCA bilesen durumunda (bellekte) tutulur. localStorage,
  sessionStorage, IndexedDB veya gunluge YAZILMAZ. Cikista ve bilesen
  sokuldugunde temizlenir — paylasilan bir bilgisayarda sonraki kullaniciya
  gorunmemeleri icin.
-->

<script lang="ts">
  import { accountNoticeText } from '../session-names.ts';
  import { onMount, onDestroy } from 'svelte';
  import { t } from '../../i18n/reactive.svelte.ts';
  import type { SettingsStore } from '../stores/settingsStore';
  import { apiFetch } from '../../api-fetch.ts';
  import { saveToken } from '../../auth-compat.ts';
  import AccountsPart from './AccountsPart.svelte';
  import HistoryPart, { type Activity } from './HistoryPart.svelte';
  import PasskeysPart from './PasskeysPart.svelte';
  import PasswordPart from './PasswordPart.svelte';
  import type { Change } from './change.ts';
  import SecretField from './SecretField.svelte';
  import SessionsPart, { type Session } from './SessionsPart.svelte';
  import { getAPI } from '../../globals.ts';

  // `store` kanonik tab sozlesmesidir; bu tab sunucuyla dogrudan konusur.
  let { store: _store }: { store: SettingsStore } = $props();
  const API = getAPI();

  type Asama = 'yukleniyor' | 'kapali' | 'kurulum' | 'dogrulama' | 'kodlar' | 'acik' | 'devredisi' | 'yenile';

  let asama       = $state<Asama>('yukleniyor');
  let hata        = $state<string | null>(null);
  let mesgul      = $state(false);
  let enabled     = $state(false);
  let kalanYedek  = $state<number | null>(null);

  // Kurulum durumu — gecicidir.
  let gizliAnahtar = $state<string>('');
  let qrKod        = $state<string>('');
  let totpKodu     = $state('');

  // HASSAS: yalnizca bellekte.
  let yedekKodlar  = $state<string[]>([]);
  let parola       = $state('');
  let kopyalandi   = $state(false);

  /** Hassas alanlari temizler. Cikis, sokme ve akis bitiminde cagrilir. */
  function hassasiTemizle(): void {
    yedekKodlar = [];
    parola = '';
    gizliAnahtar = '';
    qrKod = '';
    totpKodu = '';
  }

  async function govde(res: Response): Promise<Record<string, unknown>> {
    try { return (await res.json()) as Record<string, unknown>; } catch { return {}; }
  }
  /** The server answers in English; what it means is said in the language of the reader. */
  const reddedildi = (res: { status: number }, metin: string): string =>
    res.status === 429 ? t('auth_too_many_attempts') : metin;

  // ── Durum ────────────────────────────────────────────────────────────────
  async function durumYukle(): Promise<void> {
    hata = null;
    try {
      const res = await apiFetch(`${API}/api/2fa/status`);
      const p = await govde(res as unknown as Response);
      if (!res.ok) { hata = reddedildi(res, t("ui_durum_alinamadi", "Durum alınamadı.")); asama = 'kapali'; return; }
      enabled = Boolean(p.enabled);
      kalanYedek = typeof p.backupRemaining === 'number' ? p.backupRemaining : null;
      asama = enabled ? 'acik' : 'kapali';
    } catch {
      hata = t("ui_sunucuya_ulasilamadi", "Sunucuya ulaşılamadı.");
      asama = 'kapali';
    }
  }

  // ── Etkinlestirme ────────────────────────────────────────────────────────
  async function kurulumBaslat(): Promise<void> {
    mesgul = true; hata = null;
    try {
      const res = await apiFetch(`${API}/api/2fa/setup`, { method: 'POST' });
      const p = await govde(res as unknown as Response);
      if (!res.ok) { hata = reddedildi(res, t("ui_kurulum_baslatilamadi", "Kurulum başlatılamadı.")); return; }
      gizliAnahtar = String(p.secret ?? '');
      qrKod        = String(p.qrCode ?? '');
      asama = 'kurulum';
    } catch { hata = t("ui_sunucuya_ulasilamadi", "Sunucuya ulaşılamadı."); }
    finally { mesgul = false; }
  }

  async function kodlariKopyala(): Promise<void> {
    try { await navigator.clipboard.writeText(yedekKodlar.join('\n')); kopyalandi = true; }
    catch { hata = t('sec_codes_copy_failed'); }
  }

  async function kodDogrula(): Promise<void> {
    const kod = totpKodu.trim();
    if (!kod) { hata = t("ui_dogrulama_kodunu_girin", "Doğrulama kodunu girin."); return; }
    mesgul = true; hata = null;
    try {
      const res = await apiFetch(`${API}/api/2fa/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: kod }),
      });
      const p = await govde(res as unknown as Response);
      if (!res.ok) {
        // BASARISIZ DOGRULAMA ASLA "acik" durumuna gecmez.
        hata = reddedildi(res, t("ui_kod_dogrulanamadi", "Kod doğrulanamadı."));
        return;
      }
      if (typeof p.token === 'string') saveToken(p.token);
      const kodlar = Array.isArray(p.backupCodes) ? (p.backupCodes as string[]) : [];
      yedekKodlar = kodlar;
      totpKodu = '';
      gizliAnahtar = '';
      qrKod = '';
      enabled = true;
      kalanYedek = kodlar.length;
      asama = 'kodlar';
      happened('two_factor');
    } catch { hata = t("ui_sunucuya_ulasilamadi", "Sunucuya ulaşılamadı."); }
    finally { mesgul = false; }
  }

  function kodlariKapat(): void {
    yedekKodlar = [];
    kopyalandi = false;
    asama = 'acik';
  }

  // ── Yedek kod yenileme ───────────────────────────────────────────────────
  // Kodlar tukendiginde veya sizdigindan suphelenildiginde yeni set alinir.
  // Sunucu eski seti ATAR; istemci de onceki seti bellekte TUTMAZ.
  async function yedekKodlariYenile(): Promise<void> {
    if (parolasi && !parola) { hata = t("ui_parolanizi_girin", "Parolanızı girin."); return; }
    mesgul = true; hata = null;
    try {
      const res = await apiFetch(`${API}/api/2fa/backup-codes/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parolasi ? { password: parola } : {}),
      });
      const p = await govde(res as unknown as Response);
      if (!res.ok) {
        // Basarisiz yenileme ESKI kodlari gecersiz gostermez.
        hata = reddedildi(res, res.status === 400 && parolasi ? t('sec_password_wrong') : t('sec_regen_failed'));
        return;
      }
      const kodlar = Array.isArray(p.backupCodes) ? (p.backupCodes as string[]) : [];
      // The other sessions ended with the old codes; this one goes on with a new token.
      if (typeof p.token === 'string') saveToken(p.token);
      parola = '';                      // hassas alan hemen temizlenir
      yedekKodlar = kodlar;             // ONCEKI set uzerine YAZILIR
      kalanYedek = kodlar.length;
      asama = 'kodlar';
    } catch { hata = t("ui_sunucuya_ulasilamadi", "Sunucuya ulaşılamadı."); }
    finally { mesgul = false; }
  }

  // ── Devre disi birakma ───────────────────────────────────────────────────
  /** An account that signs in through a company has no password; there a code of the app turns it off. */
  let parolasi = $state(true);
  /** The company opens it, and there it is given no password here. */
  let sirket = $state(false);
  async function devreDisiBirak(): Promise<void> {
    if (!parola) { hata = parolasi ? t("ui_parolanizi_girin", "Parolanızı girin.") : t("ui_dogrulama_kodunu_girin", "Doğrulama kodunu girin."); return; }
    mesgul = true; hata = null;
    try {
      const res = parolasi
        ? await apiFetch(`${API}/api/2fa/disable`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: parola }),
        })
        : await apiFetch(`${API}/api/2fa`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: parola.replace(/\s/g, '') }),
        });
      const p = await govde(res as unknown as Response);
      if (!res.ok) {
        // Yanlis parola BASARI gibi gosterilmez.
        hata = reddedildi(res, res.status === 400 ? (parolasi ? t('sec_password_wrong') : t('ui_kod_dogrulanamadi')) : t('ui_devre_disi_birakilamadi'));
        return;
      }
      if (typeof p.token === 'string') saveToken(p.token);
      hassasiTemizle();
      enabled = false;
      kalanYedek = null;
      asama = 'kapali';
      happened('two_factor');
    } catch { hata = t("ui_sunucuya_ulasilamadi", "Sunucuya ulaşılamadı."); }
    finally { mesgul = false; }
  }

  // ── Final21 UX (U-01): kurtarma e-postası ──────────────────────────────────
  // Sunucu şifre sıfırlamayı destekliyordu ama kullanıcının e-posta ekleyebileceği HİÇBİR
  // yer yoktu (kayıtta da e-posta istenmez); yani sıfırlama kimseye ulaşamıyordu. Adres
  // doğrulanana kadar sıfırlama bu adrese GÖNDERİLMEZ (routes/email.ts).
  let kullaniciAdi     = $state('');
  let epostaKayitli    = $state<string | null>(null);
  let epostaDogrulandi = $state(false);
  let epostaYuklendi   = $state(false);
  /** A new address does not take the place of the verified one before its link was opened. */
  let epostaBekleyen   = $state<string | null>(null);
  let epostaGirdi      = $state('');
  let epostaMesaj      = $state<string | null>(null);
  let epostaHata       = $state<string | null>(null);
  let epostaMesgul     = $state(false);

  // ── What one part changed, the others may have words about ────────────────
  let changed = $state<Change | null>(null);
  function happened(by: Change['by']): void {
    changed = { by, at: (changed?.at ?? 0) + 1 };
    if (by !== 'two_factor') { hata = null; if (asama === 'acik' || asama === 'kapali') void durumYukle(); }
    if (by !== 'email') epostaMesaj = epostaHata = null;
    if (by !== 'elsewhere') notice = null;
    void loadSessions();
    void epostaYukle(by);
  }
  /** How the account is opened, as last read; when it differs without anybody here having changed it, somebody else did. */
  let kept = '';
  let asked = 0;

  async function epostaYukle(by: Change['by'] = 'elsewhere'): Promise<void> {
    const mine = ++asked;
    try {
      const res = await apiFetch(`${API}/api/me`);
      if (!res.ok) return;
      const p = await govde(res);
      // An answer from before the one that is asked for now says how it was.
      if (mine !== asked) return;
      kullaniciAdi = typeof p.username === 'string' ? p.username : '';
      // A password that was typed belongs to how it was before.
      if (parolasi !== (p.hasPassword !== false)) parola = '';
      parolasi = p.hasPassword !== false;
      sirket = p.companyAccount === true;
      epostaKayitli = typeof p.email === 'string' && p.email ? p.email : null;
      epostaDogrulandi = p.emailVerified === true;
      epostaBekleyen = typeof p.emailPending === 'string' && p.emailPending ? p.emailPending
        : epostaKayitli && !epostaDogrulandi ? epostaKayitli : null;
      epostaYuklendi = true;
      const now = JSON.stringify([parolasi, epostaKayitli, epostaDogrulandi, epostaBekleyen]);
      const differs = kept !== '' && kept !== now;
      kept = now;
      if (differs && by === 'elsewhere') happened('elsewhere');
    } catch { /* bölüm boş kalır; 2FA etkilenmez */ }
  }

  async function epostaGonder(path: string, body?: Record<string, string>): Promise<boolean> {
    epostaHata = null;
    epostaMesaj = null;
    epostaMesgul = true;
    try {
      const res = await apiFetch(`${API}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      if (!res.ok) {
        const why = res.status === 429 ? (await govde(res as unknown as Response)).code : null;
        epostaHata = why === 'MAIL_PAUSE' ? t('auth_mail_pause') : res.status === 429
          ? t('auth_too_many_attempts', 'Çok fazla deneme yapıldı. Biraz bekleyip tekrar dene.')
          : t('sec_recovery_failed', 'Bu adres kaydedilemedi.');
        return false;
      }
      epostaMesaj = t('tfa_mail_sent', 'Doğrulama e-postası gönderildi');
      return true;
    } catch { epostaHata = t('ui_sunucuya_ulasilamadi', 'Sunucuya ulaşılamadı.'); return false; }
    finally { epostaMesgul = false; }
  }

  async function epostaKaydet(): Promise<void> {
    const email = epostaGirdi.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      epostaMesaj = null;
      epostaHata = t('auth_forgot_invalid', 'Geçerli bir e-posta adresi gir.');
      return;
    }
    if (await epostaGonder('/api/email/add', { email })) {
      epostaGirdi = '';
      happened('email');
    }
  }

  // ── Sessions and what happened, for the parts that show them ───────────────
  let sessions = $state<Session[]>([]);
  let activity = $state<Activity[]>([]);
  let unread   = $state(false);
  let notice   = $state<string | null>(null);
  async function loadSessions(): Promise<void> {
    try {
      const res = await apiFetch(`${API}/api/me/sessions`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await govde(res as unknown as Response);
      sessions = Array.isArray(body.sessions) ? (body.sessions as Session[]) : [];
      activity = Array.isArray(body.activity) ? (body.activity as Activity[]) : [];
      unread = false;
    } catch { unread = true; }
  }

  // ── Yasam dongusu ────────────────────────────────────────────────────────
  const yenile = (event: Event) => { notice = accountNoticeText(event); void loadSessions(); void epostaYukle(); };
  // The link of a mail is opened in another tab, a passkey is taken away on another device.
  const geriGelindi = () => { if (document.visibilityState === 'visible') { void loadSessions(); void epostaYukle(); } };
  const cikisDinleyici = () => { hassasiTemizle(); enabled = false; asama = 'kapali'; };

  onMount(() => {
    document.addEventListener('bridge:auth-logout', cikisDinleyici);
    document.addEventListener('bridge:account-notice', yenile);
    document.addEventListener('visibilitychange', geriGelindi);
    void durumYukle();
    void epostaYukle();
    void loadSessions();
  });
  onDestroy(() => {
    document.removeEventListener('bridge:auth-logout', cikisDinleyici);
    document.removeEventListener('bridge:account-notice', yenile);
    document.removeEventListener('visibilitychange', geriGelindi);
    hassasiTemizle();
  });
</script>

<div class="sec-tab" data-testid="security-tab">
  <h2 class="section-title">{t('ui_guvenlik')}</h2>
  <AccountsPart />
  <SessionsPart {sessions} failed={unread} {notice} change={changed} reload={loadSessions} />
  {#if parolasi || (epostaYuklendi && !sirket)}<PasswordPart username={kullaniciAdi} has={parolasi} change={changed} ondone={() => happened('password')} />{/if}

  <PasskeysPart change={changed} ondone={() => happened('passkeys')} />

  <section class="ui-card" data-testid="sec-two-factor">
  <h3>{t('sec_2fa_title', 'İki Adımlı Doğrulama')}</h3>
  <p class="ui-text">
    {t('sec_2fa_desc', 'Hesabınıza girişte parolanıza ek olarak doğrulama uygulamanızdan bir kod istenir.')}
  </p>

  {#if hata}
    <p class="ui-note ui-note--bad" role="alert" data-testid="sec-error">{hata}</p>
  {/if}

  {#if asama === 'yukleniyor'}
    <p class="ui-text" data-testid="sec-loading">{t('sec_loading', 'Yükleniyor…')}</p>

  {:else if asama === 'kapali'}
    <p class="state"><span class="ui-badge" data-testid="sec-state">{t('sec_2fa_off', '2FA kapalı')}</span></p>
    <div class="ui-actions"><button type="button" class="ui-btn ui-btn--primary" onclick={kurulumBaslat} disabled={mesgul} data-testid="sec-enable">
      {t('sec_enable', 'İki adımlı doğrulamayı aç')}
    </button></div>

  {:else if asama === 'kurulum'}
    <p class="ui-text">{t('sec_scan', 'Doğrulama uygulamanızla QR kodu okutun veya anahtarı elle girin.')}</p>
    {#if qrKod}
      <img class="sec-qr" src={qrKod} alt={t('sec_qr_alt', '2FA QR kodu')} data-testid="sec-qr" />
    {/if}
    <span class="ui-label" id="sec-secret-name">{t('sec_manual', 'Elle giriş anahtarı')}</span>
    <code class="sec-secret" aria-labelledby="sec-secret-name" data-testid="sec-secret">{#each gizliAnahtar.match(/.{1,4}/g) ?? [] as dortlu, i (i)}<span>{dortlu}</span>{/each}</code>

    <label class="ui-label" for="sec-code">{t('sec_code', 'Uygulamadaki 6 haneli kod')}</label>
    <input
      id="sec-code" class="ui-input short" data-testid="sec-code"
      bind:value={totpKodu} inputmode="numeric" autocomplete="one-time-code"
      maxlength="8" placeholder="123456"
      onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void kodDogrula(); } }} />
    <div class="ui-actions"><button type="button" class="ui-btn ui-btn--primary" onclick={kodDogrula} disabled={mesgul} data-testid="sec-verify">
      {t('sec_verify', 'Doğrula ve etkinleştir')}
    </button></div>

  {:else if asama === 'kodlar'}
    <p class="ui-note ui-note--warn" data-testid="sec-codes-warning">
      {t('sec_codes_warn', 'Bu yedek kodları güvenli bir yere kaydedin. Bir daha gösterilmeyecekler. Her kod yalnızca BİR kez kullanılabilir.')}
    </p>
    <ul class="sec-codes" data-testid="sec-codes">
      {#each yedekKodlar as kod (kod)}
        <li><code>{kod}</code></li>
      {/each}
    </ul>
    <div class="ui-actions">
      <button type="button" class="ui-btn" onclick={() => void kodlariKopyala()} data-testid="sec-codes-copy">{kopyalandi ? t('sec_codes_copied') : t('copy')}</button>
      <button type="button" class="ui-btn ui-btn--primary" onclick={kodlariKapat} data-testid="sec-codes-done">{t('sec_codes_done', 'Kaydettim, kapat')}</button>
    </div>

  {:else if asama === 'acik'}
    <p class="state"><span class="ui-badge ui-badge--on" data-testid="sec-state">{t('sec_2fa_on', '2FA açık')}</span></p>
    {#if kalanYedek !== null && kalanYedek <= 2}<p class="ui-note ui-note--warn" data-testid="sec-codes-low">{t('sec_codes_low')}</p>{/if}
    {#if kalanYedek !== null}
      <p class="ui-text" data-testid="sec-remaining">
        {t('sec_backup_left', 'Kalan yedek kod')}: {kalanYedek}
      </p>
    {/if}
    <div class="ui-actions">
      <button type="button" class="ui-btn" onclick={() => { hata = null; parola = ''; asama = 'yenile'; }} data-testid="sec-regen-start">
        {t('sec_regen', 'Yedek kodları yenile')}
      </button>
      <button type="button" class="ui-btn ui-btn--danger" onclick={() => { hata = null; asama = 'devredisi'; }} data-testid="sec-disable-start">
        {t('sec_disable', 'İki adımlı doğrulamayı kapat')}
      </button>
    </div>

  {:else if asama === 'yenile'}
    <p class="ui-note ui-note--warn" data-testid="sec-regen-warning">
      {t('sec_regen_warn', 'Yeni kodlar üretilince ESKİ yedek kodlarınız geçersiz olur.')}
    </p>
    {#if parolasi}
      <div class="short"><SecretField id="sec-regen-pass" label={t('sec_password', 'Parola')} testid="sec-regen-password" bind:value={parola} onenter={() => void yedekKodlariYenile()} /></div>
    {/if}
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn--primary" onclick={yedekKodlariYenile} disabled={mesgul} data-testid="sec-regen-confirm">
        {t('sec_regen_do', 'Yenile')}
      </button>
      <button type="button" class="ui-btn" onclick={() => { parola = ''; hata = null; asama = 'acik'; }} data-testid="sec-regen-cancel">
        {t('sec_cancel', 'Vazgeç')}
      </button>
    </div>

  {:else if asama === 'devredisi'}
    {#if parolasi}
      <p class="ui-text">{t('sec_disable_confirm', 'Kapatmak için parolanızı girin.')}</p>
      <div class="short"><SecretField id="sec-pass" label={t('sec_password', 'Parola')} testid="sec-password" bind:value={parola} onenter={() => void devreDisiBirak()} /></div>
    {:else}
      <label class="ui-label" for="sec-off-code">{t('sec_code')}</label>
      <input id="sec-off-code" class="ui-input short" data-testid="sec-off-code" bind:value={parola} inputmode="numeric" autocomplete="one-time-code" maxlength="8" />
    {/if}
    <div class="ui-actions">
      <button type="button" class="ui-btn ui-btn--danger-solid" onclick={devreDisiBirak} disabled={mesgul} data-testid="sec-disable-confirm">
        {t('sec_disable_do', 'Kapat')}
      </button>
      <button type="button" class="ui-btn" onclick={() => { parola = ''; hata = null; asama = 'acik'; }} data-testid="sec-disable-cancel">
        {t('sec_cancel', 'Vazgeç')}
      </button>
    </div>
  {/if}
  </section>

  <section class="ui-card" data-testid="sec-recovery">
    <h3>{t('sec_recovery_title', 'Kurtarma e-postası')}</h3>
    <p class="ui-text">{t('sec_recovery_desc', 'Şifreni unutursan sıfırlama bağlantısı yalnızca bu adrese, adres doğrulandıktan sonra gönderilir.')}</p>
    {#if epostaKayitli && epostaDogrulandi}
      <p class="state" data-testid="sec-recovery-state"><strong>{epostaKayitli}</strong> <span class="ui-badge ui-badge--on">{t('sec_recovery_verified', 'Doğrulandı')}</span></p>
    {/if}
    {#if epostaBekleyen}
      <p class="ui-note ui-note--warn" data-testid="sec-recovery-waiting">
        {epostaDogrulandi
          ? t('sec_recovery_waiting', undefined, { email: epostaBekleyen })
          : `${epostaBekleyen} — ${t('sec_recovery_pending', 'Doğrulama bekleniyor — gelen kutundaki bağlantıya tıkla.')}`}
      </p>
      <div class="ui-actions"><button type="button" class="ui-btn" onclick={() => void epostaGonder('/api/email/resend')} disabled={epostaMesgul} data-testid="sec-recovery-resend">
        {t('sec_recovery_resend', 'Bağlantıyı yeniden gönder')}
      </button></div>
    {/if}
    {#if epostaYuklendi && !epostaKayitli && !epostaBekleyen}
      <p class="ui-note ui-note--warn" data-testid="sec-recovery-none">{t('sec_recovery_none')}</p>
    {/if}
    <label class="ui-label" for="sec-recovery-email">{t('markup_e_posta_0ff610b', 'E-posta')}</label>
    <div class="ui-actions">
      <input
        id="sec-recovery-email" class="ui-input mail" data-testid="sec-recovery-input"
        type="email" autocomplete="email" bind:value={epostaGirdi}
        onkeydown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void epostaKaydet(); } }} />
      <button type="button" class="ui-btn ui-btn--primary" onclick={epostaKaydet} disabled={epostaMesgul} data-testid="sec-recovery-save">
        {t('sec_recovery_save', 'Kaydet ve doğrula')}
      </button>
    </div>
    {#if epostaMesaj}<p class="ui-note ui-note--good" role="status" data-testid="sec-recovery-message">{epostaMesaj}</p>{/if}
    {#if epostaHata}<p class="ui-note ui-note--bad" role="alert" data-testid="sec-recovery-error">{epostaHata}</p>{/if}
  </section>

  <HistoryPart first={activity} />
</div>

<style>
  .sec-tab { display: flex; flex-direction: column; gap: 16px; }
  .state { margin: 0; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; overflow-wrap: anywhere; }
  .sec-secret { padding: 8px 12px; border-radius: var(--radius-control); background: var(--bg-1); color: var(--text-primary);
    font-family: var(--font-mono, monospace); letter-spacing: .04em; overflow-wrap: anywhere; user-select: all; }
  /* Groups of four are easier to type; what is copied has no gaps. */
  .sec-secret span:not(:last-child) { margin-right: .5em; }
  /* The picture brings its own light ground. */
  .sec-qr { width: 192px; height: 192px; border-radius: var(--radius-control); }
  .short { max-width: 420px; }
  .mail { flex: 1 1 220px; width: auto; }
  .sec-codes { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 6px 14px; list-style: none; margin: 0;
    padding: 12px 14px; border-radius: var(--radius-control); background: var(--bg-1); color: var(--text-primary); font-family: var(--font-mono, monospace); }
</style>
