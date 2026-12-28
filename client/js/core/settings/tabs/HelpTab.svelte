<script lang="ts">
  // client/js/core/settings/tabs/HelpTab.svelte — help inside the app (directive 44: help center, FAQ, account recovery,
  // troubleshooting). Each answer names only what Bridge does today (docs/HELP.md is the same text for operators).
  import { t } from '../../i18n/reactive.svelte.ts';
  import type { SettingsStore } from '../stores/settingsStore';
  import { BridgeRegistry } from '../../bridge-registry.ts';
  import { SHORTCUT_ACTIONS, SHORTCUT_LABEL_KEYS, currentShortcuts, formatCombo } from '../../shortcuts/keymap.ts';

  let { store }: { store: SettingsStore } = $props();

  const faq = $derived([
    { q: t('help_q_signin', 'Giriş yapamıyorum.'), a: t('help_a_signin', 'Giriş formu nedenini söyler. Çok sayıda denemeden sonra bir bekleme olur ve ne kadar süreceği yazılır. Şifrenizi unuttuysanız "Şifremi unuttum" bağlantısını seçin: Güvenlik altında eklediğiniz kurtarma e-postasına bir sıfırlama bağlantısı gider. İki adımlı girişte telefonunuz yoksa bir yedek kod kullanın.') },
    { q: t('help_q_find', 'Bir şeyi nasıl hızlıca bulurum?'), a: t('help_a_find', 'Ctrl+K (Mac\'te Cmd+K) kanalları, kişileri ve ayarların her bölümünü açar.') },
    { q: t('help_q_read', 'Mesajlarımı kim okuyabilir?'), a: t('help_a_read', 'Sıradan bir konuşmada içindekiler ve ilke olarak sunucuyu işleten kişi. Şifreli olarak işaretlenmiş bir konuşmada yalnızca içindekiler. Kimin orada olduğundan emin olmak için iki taraftaki kodu karşılaştırın.') },
    { q: t('help_q_old_e2ee', 'Yeni bir cihazda eski şifreli mesajları neden göremiyorum?'), a: t('help_a_old_e2ee', 'Bir cihaz yalnızca katıldıktan sonra gönderilenleri okuyabilir. Yedeği anahtarıyla geri yükleyin ya da mesajları eski cihazda okuyun.') },
    { q: t('help_q_appeal', 'Yanlışlıkla yasaklandım, çıkarıldım ya da susturuldum.'), a: t('help_a_appeal', '30 gün içinde Gizlilik altındaki Kararlar ve itirazlar bölümünü açın. Her karara bir kez itiraz edilebilir, ilk kararı verenden başka biri karar verir ve yanıt oraya gelir.') },
    { q: t('help_q_trouble', 'Biri beni rahatsız ediyor.'), a: t('help_a_trouble', 'Onu engelleyin, mesajı menüsünden bildirin ve Gizlilik altında size kimlerin yazabileceğini seçin.') },
    { q: t('help_q_data', 'Verilerimi nasıl alırım ya da hesabımı nasıl silerim?'), a: t('help_a_data', 'Gizlilik altında verilerinizi dışa aktarabilir ya da hesabınızı silebilirsiniz. Önce sahibi olduğunuz toplulukları devredin.') },
  ]);

  const recovery = $derived([
    t('help_rec_1', 'Giriş ekranında "Şifremi unuttum" bağlantısını seçin ve hesabınızın e-posta adresini girin. Adres var olsa da olmasa da yanıt aynıdır.'),
    t('help_rec_2', 'E-postadaki bağlantıyı açın ve yeni bir şifre seçin. Bağlantı bir saat geçerlidir.'),
    t('help_rec_3', 'İki adımlı giriş kullanıyorsanız ve telefonunuz yanınızda değilse yedek kodlarınızdan biriyle girin. Her kod bir kez çalışır.'),
    t('help_rec_4', 'Girdikten sonra Güvenlik altında yeni yedek kodlar oluşturun ve hangi cihazların oturum açtığına bakın. Tanımadıklarınızın oturumunu kapatın.'),
    t('help_rec_5', 'E-posta adresi ya da yedek kod olmadan yalnızca sunucunuzu işletenler yardım edebilir; hesabın size ait olduğunu kanıtlamanızı isterler.'),
  ]);

  // D29-09-06: the first-run tour is optional; it can be skipped and seen again from here at any time.
  const tourOffered = BridgeRegistry.has('showOnboardingWizard');
  function showTour(): void {
    BridgeRegistry.call('closeSettingsModal');
    BridgeRegistry.call('showOnboardingWizard');
  }
  // D29-09-03: the shortcuts as they are set now, which may not be the defaults.
  const shortcuts = currentShortcuts();

  const troubles = $derived([
    { seen: t('help_t_mic', 'Kimse beni duymuyor'), look: t('help_t_mic_do', 'Sistemin mikrofon izni, Ses ve görüntü altındaki seçili cihaz, mikrofon düğmesi ve bu kanalda konuşma izniniz olup olmadığı.') },
    { seen: t('help_t_home', 'Aramalar yalnızca evde bağlanıyor'), look: t('help_t_home_do', 'Bazı ağlar için sunucunun bir aktarıcıya (TURN) ihtiyacı vardır ve şirket ağı bunu engelleyebilir. Sunucunuzu işletenlere söyleyin.') },
    { seen: t('help_t_breaks', 'Ses kesiliyor, görüntü yok'), look: t('help_t_breaks_do', 'Yavaş bir bağlantıda önce ses gider, görüntü bekler. Kamerayı ya da ekran paylaşımını kapatın.') },
    { seen: t('help_t_sending', 'Mesajlar "gönderiliyor" durumunda kalıyor'), look: t('help_t_sending_do', 'Bağlantıyı kontrol edin. Bağlantı geri geldiğinde kendiliğinden giderler.') },
    { seen: t('help_t_upload', 'Yüklemeler başarısız oluyor'), look: t('help_t_upload_do', 'Dosya sunucunun boyut sınırını aşıyor olabilir ya da sunucuda yer kalmamış olabilir.') },
    { seen: t('help_t_look', 'Uygulama yanlış görünüyor ya da açılmıyor'), look: t('help_t_look_do', 'Ekran kartı sürücüsünü güncelleyin, ardından Görünüm altında görünümü sıfırlayın.') },
  ]);
</script>

<div class="tab-content help-tab" data-testid="help-tab">
  <div class="ui-card">
    <h3>{t('help_faq', 'Sorular')}</h3>
    {#each faq as item (item.q)}
      <details class="help-item">
        <summary>{item.q}</summary>
        <p>{item.a}</p>
      </details>
    {/each}
  </div>

  <div class="ui-card" data-testid="help-start">
    <h3>{t('help_start')}</h3>
    {#if tourOffered}
      <p>{t('help_tour_text')}</p>
      <button type="button" class="btn" data-testid="help-show-tour" onclick={showTour}>{t('help_tour_show')}</button>
    {/if}
    <h4 class="help-sub">{t('kb_title')}</h4>
    <dl class="help-troubles help-shortcuts">
      {#each SHORTCUT_ACTIONS as action (action)}
        <dt>{t(SHORTCUT_LABEL_KEYS[action])}</dt><dd>{#if shortcuts[action]}<kbd>{formatCombo(shortcuts[action])}</kbd>{:else}{t('kb_none')}{/if}</dd>
      {/each}
    </dl>
    <button type="button" class="btn" data-testid="help-change-shortcuts" onclick={() => store.setTab('controls')}>{t('help_shortcuts_change')}</button>
  </div>

  <div class="ui-card">
    <h3>{t('help_recovery', 'Hesabınıza geri dönmek')}</h3>
    <ol class="help-steps">{#each recovery as step (step)}<li>{step}</li>{/each}</ol>
    <p class="field-note">{t('help_never_password', 'Bridge\'den ya da sunucunuzdan hiç kimse şifrenizi ya da bir giriş kodunu asla istemez.')}</p>
  </div>

  <div class="ui-card">
    <h3>{t('help_troubles', 'Bir şey çalışmadığında')}</h3>
    <dl class="help-troubles">
      {#each troubles as row (row.seen)}<dt>{row.seen}</dt><dd>{row.look}</dd>{/each}
    </dl>
  </div>

  <div class="ui-card">
    <h3>{t('help_still', 'Hâlâ takıldınız mı?')}</h3>
    <p>{t('help_still_text', 'Geri bildirim gönderin ve yanıt verilmesine izin verin: destek görür ve yanıtlayabilir, yanıtı Gizlilik altında görürsünüz. Ne yaptığınızı, ne olduğunu ve ne beklediğinizi yazın. Şifre ya da başkalarının mesajlarını eklemeyin.')}</p>
    <button type="button" class="btn btn-primary" onclick={() => store.setTab('privacy')}>{t('help_open_feedback', 'Geri bildirim gönder')}</button>
  </div>
</div>

<style>
.help-tab { display: flex; flex-direction: column; gap: 12px; }
.help-sub { margin: 14px 0 6px; font-size: var(--text-sm); color: var(--text-muted); }
.help-shortcuts kbd { padding: 1px 6px; border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 5px; font-family: var(--font-mono, monospace); }
.help-item { border-top: 1px solid var(--border, rgba(120,120,255,0.18)); padding: 8px 0; }
.help-item summary { cursor: pointer; font-weight: 600; }
.help-item p { margin: 6px 0 0; }
.help-steps { margin: 0; padding-inline-start: 20px; display: flex; flex-direction: column; gap: 4px; }
.help-troubles { display: grid; grid-template-columns: minmax(8rem, max-content) 1fr; gap: 6px 14px; margin: 0; }
.help-troubles dt { font-weight: 600; }
.help-troubles dd { margin: 0; }
</style>
