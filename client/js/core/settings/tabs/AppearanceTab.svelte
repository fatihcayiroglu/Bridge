<!-- client/js/core/settings/tabs/AppearanceTab.svelte -->
<script lang="ts">
  import { t } from '../../i18n/reactive.svelte.ts';
  import { onMount, onDestroy } from 'svelte';
  import type { SettingsStore } from '../stores/settingsStore';
  import { BridgeRegistry } from '../../bridge-registry';
  import {
    THEMES,
    THEME_LABEL_KEYS,
    currentTheme,
    followsSystem,
    isTheme,
    type ThemeId,
  } from '../../theme-store';
  import {
    getLayoutMode,
    setLayoutMode,
    type BridgeLayoutMode,
  } from '../../layout-prefs';
  // Faz 12 sonrası — DİL SEÇİCİ.
  // 10 dillik çeviri tabloları ve `setLocale` zaten vardı; eksik olan tek şey
  // kullanıcının dili seçebileceği erişilebilir bir kontroldü.
  import { SUPPORTED_LOCALES, locale, setLocale, type Locale } from '../../i18n/index.ts';

  let { store: _store }: { store: SettingsStore } = $props();

  const THEME_OPTIONS = $derived(THEMES.map(id => ({
    id,
    label: t(THEME_LABEL_KEYS[id]),
  })));

  // Yalnızca gerçekten desteklenen diller listelenir (i18n/index.ts:13).
  const LOCALE_OPTIONS = (Object.entries(SUPPORTED_LOCALES) as [Locale, string][])
    .map(([id, label]) => ({ id, label }));

  let selectedLocale = $state<Locale>(locale.current);
  let localeBusy     = $state(false);

  // Dil başka bir yerden değişirse (ör. başka bir akış) seçici senkron kalır.
  // Abonelik onDestroy'da bırakılır — kapatılan modal bayat dinleyici bırakmaz.
  const stopLocaleSub = locale.subscribe(loc => { selectedLocale = loc; });

  async function onLocaleChange(event: Event): Promise<void> {
    const next = (event.currentTarget as HTMLSelectElement).value as Locale;
    if (next === locale.current) return;
    localeBusy = true;
    try {
      // setLocale tabloyu yükler, localStorage['bridge_locale']'e yazar,
      // <html lang> günceller ve aboneleri bilgilendirir — DOM uygulayıcısı
      // bu aboneliğe bağlı olduğu için çeviriler anında yenilenir.
      await setLocale(next);
    } finally {
      localeBusy = false;
    }
  }

  const LAYOUTS: { id: BridgeLayoutMode; label: string; desc: string }[] = $derived.by(() => [
    { id: 'classic', label: t('ui_classic', 'Klasik'), desc: t('ui_classic_desc', 'Hub + Space listesi + sohbet') },
    { id: 'focus',   label: t('ui_focus', 'Odak'),   desc: t("ui_sohbet_oncelikli_dar_hub_rail", "Sohbet öncelikli — dar hub rail") },
    { id: 'compact', label: t('ui_compact', 'Kompakt'), desc: t("ui_dar_paneller_daha_fazla_icerik_alani", "Dar paneller, daha fazla içerik alanı") },
  ]);

  const TEXT_SIZES = $derived([
    { id: 'classic' as const, label: t('appearance_text_classic', 'Klasik'), desc: t('appearance_text_classic_hint', 'Bridge\'in önceki boyutu') },
    { id: 'standard' as const, label: t('appearance_text_standard', 'Standart'), desc: t('appearance_text_standard_hint', 'Rahat okumak için biraz daha büyük') },
    { id: 'large' as const, label: t('appearance_text_large', 'Büyük'), desc: t('appearance_text_large_hint', 'Her yerde daha büyük yazı') },
    { id: 'larger' as const, label: t('appearance_text_larger', 'En büyük'), desc: t('appearance_text_larger_hint', 'En büyük yazı') },
  ]);
  let selectedTextSize = $state<'classic' | 'standard' | 'large' | 'larger'>(
    BridgeRegistry.call<'classic' | 'standard' | 'large' | 'larger'>('getTextSize') ?? 'standard',
  );
  function applyTextSize(id: 'classic' | 'standard' | 'large' | 'larger') {
    selectedTextSize = id;
    BridgeRegistry.call('setTextSize', id);
  }

  // D29-02-06: colours that stay apart for the common kinds of colour blindness (css/modules/colour-vision.css).
  type Vision = 'typical' | 'red-green' | 'blue-yellow';
  const VISIONS = $derived([
    { id: 'typical' as const, label: t('cv_typical'), desc: t('cv_typical_hint') },
    { id: 'red-green' as const, label: t('cv_red_green'), desc: t('cv_red_green_hint') },
    { id: 'blue-yellow' as const, label: t('cv_blue_yellow'), desc: t('cv_blue_yellow_hint') },
  ]);
  let selectedVision = $state<Vision>(BridgeRegistry.call<Vision>('getColourVision') ?? 'typical');
  function applyVision(id: Vision) {
    selectedVision = id;
    BridgeRegistry.call('setColourVision', id);
  }

  // D10-34-14: easier reading (css/modules/reading-ease.css).
  type Reading = 'standard' | 'easy';
  const READINGS = $derived([
    { id: 'standard' as const, label: t('rd_standard'), desc: t('rd_standard_hint') },
    { id: 'easy' as const, label: t('rd_easy'), desc: t('rd_easy_hint') },
  ]);
  let selectedReading = $state<Reading>(BridgeRegistry.call<Reading>('getReadingStyle') ?? 'standard');
  function applyReading(id: Reading) {
    selectedReading = id;
    BridgeRegistry.call('setReadingStyle', id);
  }

  const DENSITIES = $derived([
    { id: 'comfortable' as const, rows: 3, label: t('markup_rahat_f39784b', "Rahat"), desc: t("appearance_comfortable_hint") },
    { id: 'compact' as const, rows: 5, label: t('ui_compact'), desc: t("appearance_compact_hint") },
  ]);

  // ThemeManager/theme-store is the single owner of persistence and DOM state.
  // This tab only reflects that state and requests changes through its registry
  // contract; it must not create a second storage key or update one DOM root only.
  let selectedTheme = $state<ThemeId | 'system'>(followsSystem() ? 'system' : currentTheme());
  let selectedLayout = $state(getLayoutMode());
  let selectedDensity = $state<'comfortable' | 'compact'>(
    BridgeRegistry.call<'comfortable' | 'compact'>('getUiDensity') ?? 'comfortable',
  );

  function requestTheme(id: ThemeId | 'system') {
    BridgeRegistry.call('setTheme', id);
  }

  function onThemeChanged(event: Event) {
    const next = (event as CustomEvent<{ theme?: unknown }>).detail?.theme;
    if (isTheme(next)) selectedTheme = followsSystem() ? 'system' : next;
  }

  function applyLayout(id: BridgeLayoutMode) {
    selectedLayout = id;
    setLayoutMode(id);
  }

  function applyDensity(id: 'comfortable' | 'compact') {
    selectedDensity = id;
    BridgeRegistry.call('setUiDensity', id);
  }

  onMount(() => {
    selectedTheme = followsSystem() ? 'system' : currentTheme();
    document.addEventListener('bridge:theme-changed', onThemeChanged);
  });

  onDestroy(() => {
    document.removeEventListener('bridge:theme-changed', onThemeChanged);
    stopLocaleSub();
  });
</script>

<!-- Bridge in small: the servers, the channels, the conversation, the people. With a theme it wears the real colours of it. -->
{#snippet shell(mode: BridgeLayoutMode, theme?: ThemeId)}
  <span class="mini {mode}" data-theme={theme}><i class="rail"><b></b><b></b><b></b></i><i class="side"><b></b><b></b><b></b></i><i class="chat"><b></b><b></b><b></b><b class="box"></b></i><i class="people"><b></b><b></b></i></span>
{/snippet}
{#snippet mark()}
  <svg class="look-mark" aria-hidden="true" viewBox="0 0 16 16"><path d="m4.4 8.3 2.4 2.4 4.8-5.2"/></svg>
{/snippet}

<section class="appearance" aria-labelledby="appearance-heading">
  <h2 id="appearance-heading" class="section-title">{t('app_appearance', 'Görünüm')}</h2>

  <fieldset class="look-group">
    <legend class="field-label">{t('markup_tema_6ae1bca', "Tema")}</legend>
    <div class="look-options theme-options">
      <button
        type="button"
        class="look-btn theme-btn"
        class:selected={selectedTheme === 'system'}
        aria-pressed={selectedTheme === 'system'}
        data-testid="theme-system"
        onclick={() => requestTheme('system')}
      >
        <span class="look-preview" aria-hidden="true">{@render shell('classic', 'light')}<span class="look-half">{@render shell('classic', 'dark')}</span></span>
        <span class="look-label">{t('theme_system')}</span>
        {@render mark()}
      </button>
      {#each THEME_OPTIONS as theme (theme.id)}
        <button
          type="button"
          class="look-btn theme-btn"
          class:selected={selectedTheme === theme.id}
          aria-pressed={selectedTheme === theme.id}
          aria-label={t('theme_aria', undefined, { theme: theme.label })}
          onclick={() => requestTheme(theme.id)}
        >
          <span class="look-preview" aria-hidden="true">{@render shell('classic', theme.id)}</span>
          <span class="look-label">{theme.label}</span>
          {@render mark()}
        </button>
      {/each}
    </div>
  </fieldset>

  <fieldset class="look-group layout-group">
    <legend class="field-label">{t('app_layout', 'Düzen')}</legend>
    <div class="look-options layout-options">
      {#each LAYOUTS as layout (layout.id)}
        <button
          type="button"
          class="look-btn layout-btn"
          class:selected={selectedLayout === layout.id}
          aria-pressed={selectedLayout === layout.id}
          onclick={() => applyLayout(layout.id)}
        >
          <span class="look-preview" aria-hidden="true">{@render shell(layout.id)}</span>
          <span class="look-words"><span class="look-label layout-label">{layout.label}</span><span class="layout-desc">{layout.desc}</span></span>
          {@render mark()}
        </button>
      {/each}
    </div>
  </fieldset>

  <!-- Yogunluk grubu, Duzen grubuyla AYNI siniflari tasiyordu; iki grup
       birbirinden ayirt edilemiyordu (ne bicemde ne de erisilebilirlik
       agacinda ne de testlerde). Kendi kancasini alir. -->
  <fieldset class="look-group layout-group density-group">
    <legend class="field-label">{t("appearance_content_density")}</legend>
    <p class="field-hint">{t('markup_kompakt_mod_masaustunde_daha_fazla_sohbet_ve_kan_149babf', "Kompakt mod masaüstünde daha fazla sohbet ve kanal gösterir; dokunmatik hedefler küçültülmez.")}</p>
    <div class="look-options density-options">
      {#each DENSITIES as density (density.id)}
        <button type="button" class="look-btn layout-btn" class:selected={selectedDensity === density.id}
                aria-pressed={selectedDensity === density.id} onclick={() => applyDensity(density.id)}>
          <span class="look-preview" aria-hidden="true"><span class="rows {density.id}">{#each { length: density.rows } as _, at (at)}<i></i>{/each}</span></span>
          <span class="look-words"><span class="look-label layout-label">{density.label}</span><span class="layout-desc">{density.desc}</span></span>
          {@render mark()}
        </button>
      {/each}
    </div>
  </fieldset>

  <fieldset class="look-group text-size-group">
    <legend class="field-label">{t('appearance_text_size', 'Yazı boyutu')}</legend>
    <p class="field-hint">{t('appearance_text_size_hint', 'Bu cihazda Bridge\'deki tüm yazıların boyutunu değiştirir. Klasik, önceki görünümü korur.')}</p>
    <div class="look-options text-size-options">
      {#each TEXT_SIZES as size (size.id)}
        <button type="button" class="look-btn layout-btn" class:selected={selectedTextSize === size.id}
                aria-pressed={selectedTextSize === size.id} onclick={() => applyTextSize(size.id)}>
          <span class="look-preview text-size-preview" aria-hidden="true" data-size={size.id}>Aa</span>
          <span class="look-words"><span class="look-label layout-label">{size.label}</span><span class="layout-desc">{size.desc}</span></span>
          {@render mark()}
        </button>
      {/each}
    </div>
  </fieldset>

  <fieldset class="look-group colour-vision-group">
    <legend class="field-label">{t('cv_title')}</legend>
    <p class="field-hint">{t('cv_hint')}</p>
    <div class="look-options colour-vision-options">
      {#each VISIONS as vision (vision.id)}
        <button type="button" class="look-btn layout-btn" class:selected={selectedVision === vision.id} data-testid={`colour-vision-${vision.id}`}
                aria-pressed={selectedVision === vision.id} onclick={() => applyVision(vision.id)}>
          <span class="look-preview vision-preview" aria-hidden="true">{#each ['good', 'away', 'danger'] as kind (kind)}<i class="cv-swatch" data-vision={vision.id} data-kind={kind}></i>{/each}</span>
          <span class="look-words"><span class="look-label layout-label">{vision.label}</span><span class="layout-desc">{vision.desc}</span></span>
          {@render mark()}
        </button>
      {/each}
    </div>
  </fieldset>

  <fieldset class="look-group reading-group">
    <legend class="field-label">{t('rd_title')}</legend>
    <p class="field-hint">{t('rd_hint')}</p>
    <div class="look-options reading-options">
      {#each READINGS as reading (reading.id)}
        <button type="button" class="look-btn layout-btn" class:selected={selectedReading === reading.id} data-testid={`reading-${reading.id}`}
                aria-pressed={selectedReading === reading.id} onclick={() => applyReading(reading.id)}>
          <span class="look-preview reading-preview" data-reading-preview={reading.id} aria-hidden="true">Aa Bb</span>
          <span class="look-words"><span class="look-label layout-label">{reading.label}</span><span class="layout-desc">{reading.desc}</span></span>
          {@render mark()}
        </button>
      {/each}
    </div>
  </fieldset>

  <div class="form-group">
    <label class="field-label" for="locale-select">{t('markup_dil_e194b23', "Dil")}</label>
    <p class="field-hint">
      {t('markup_arayuz_dili_secim_bu_tarayicida_hatirlanir_42a93af', "Arayüz dili. Seçim bu tarayıcıda hatırlanır.")}
    </p>
    <select
      id="locale-select"
      class="locale-select"
      value={selectedLocale}
      disabled={localeBusy}
      onchange={onLocaleChange}
    >
      {#each LOCALE_OPTIONS as opt (opt.id)}
        <option value={opt.id}>{opt.label}</option>
      {/each}
    </select>
  </div>
</section>

<style>
  .appearance { max-width: 860px; }
  .section-title { margin: 0 0 24px; color: var(--text-primary); font: 750 var(--text-xl)/1.2 var(--font-display); }
  .field-label { display: block; margin-bottom: 12px; color: var(--text-muted); font: 700 var(--text-xs)/1.3 var(--font-sans); letter-spacing: .06em; text-transform: uppercase; }
  .field-hint { margin: -6px 0 14px; color: var(--text-muted); font-size: var(--text-sm); line-height: 1.45; }
  .look-group { min-width: 0; border: none; padding: 0; margin: 0 0 22px; }
  .look-options { display: grid; gap: 12px; }
  .theme-options { grid-template-columns: repeat(7, minmax(0, 1fr)); }
  .layout-options { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .density-options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .colour-vision-options { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .vision-preview { display: flex; align-items: center; justify-content: center; gap: 8px; height: 48px; }

  .text-size-options { grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); }
  .reading-preview { display: grid; place-items: center; font-weight: 600; color: var(--text-primary); }
  .reading-preview[data-reading-preview="easy"] { font-family: var(--font-reading); letter-spacing: 0.12em; word-spacing: 0.16em; }
  .text-size-preview { display: grid; place-items: center; font-weight: 700; color: var(--text-primary); }
  .text-size-preview[data-size="classic"] { font-size: var(--text-base); }
  .text-size-preview[data-size="standard"] { font-size: var(--text-md); }
  .text-size-preview[data-size="large"] { font-size: calc(17px * var(--font-scale, 1)); }
  .text-size-preview[data-size="larger"] { font-size: calc(19px * var(--font-scale, 1)); }
  .look-btn { position: relative; display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 8px 8px 10px; color: var(--text-secondary); font-size: var(--text-sm); text-align: start; cursor: pointer; background: var(--bg-3); border: 1px solid var(--border-strong); border-radius: var(--radius-surface); transition: border-color var(--duration-fast), background var(--duration-fast), color var(--duration-fast); }
  .theme-btn { text-align: center; }
  /* Three looks that are not taken for one another: the mouse changes the ground only, what is chosen wears the accent and its
     mark, and the keyboard draws a ring in the colour of the text, with a gap, around either of them. */
  @media (hover: hover) { .look-btn:hover { color: var(--text-primary); background: var(--bg-4); } }
  .look-btn.selected { color: var(--text-primary); background: var(--brand-bg); border-color: var(--brand-ink); box-shadow: 0 0 0 1px var(--brand-ink); }
  .look-label { font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
  .look-btn.selected .look-label { font-weight: 750; }
  .look-words { display: grid; gap: 3px; min-width: 0; padding-inline: 4px; }
  .layout-desc { color: var(--text-secondary); font-size: var(--text-xs); line-height: 1.4; }
  /* Chosen is said by more than a colour. */
  .look-mark { position: absolute; inset-block-start: 4px; inset-inline-end: 4px; width: 20px; height: 20px; padding: 2px; visibility: hidden; fill: none; stroke: var(--bg-2); stroke-linecap: round; stroke-linejoin: round; stroke-width: 2; background: var(--brand-ink); border: 2px solid var(--bg-2); border-radius: 50%; box-sizing: border-box; }
  .look-btn.selected .look-mark { visibility: visible; }

  .look-preview { position: relative; display: block; width: 100%; height: 64px; overflow: hidden; background: var(--bg-2); border: 1px solid var(--border-strong); border-radius: var(--radius-control); }
  .layout-options .look-preview { height: 84px; }
  .density-options .look-preview { height: 48px; }
  .look-half { position: absolute; inset: 0; clip-path: polygon(58% 0, 100% 0, 100% 100%, 42% 100%); }
  /* The colour of a theme is worked out where the theme is set: here once more, for the theme of the picture. */
  .mini { --mini: var(--brand); }
  .mini[data-theme] { --mini: hsl(var(--brand-h), var(--brand-s), 58%); }
  .mini:is([data-theme="dark"], [data-theme="light"], [data-theme="amoled"]) { --brand-h: 210; --brand-s: 88%; }
  .mini[data-theme="light"] { --mini: hsl(var(--brand-h), var(--brand-s), 46%); }
  .mini[data-theme="midnight"] { --mini: hsl(var(--brand-h), var(--brand-s), 65%); }
  .mini[data-theme="contrast"] { --mini: hsl(var(--brand-h), 100%, 76%); }
  .mini[data-theme="contrast"] b { opacity: 1; }
  .mini { position: absolute; inset: 0; display: grid; grid-template-columns: 11% 25% minmax(0, 1fr) 19%; background: var(--surface-content); }
  .mini.focus { grid-template-columns: 8% 19% minmax(0, 1fr) 16%; }
  .mini.compact { grid-template-columns: 8% 15% minmax(0, 1fr) 13%; }
  .mini i, .rows i { display: flex; min-width: 0; }
  .mini i { flex-direction: column; gap: 5px; padding: 6px 4px; }
  .mini b { display: block; height: 4px; background: var(--text-muted); border-radius: 2px; opacity: .55; }
  .mini .rail { align-items: center; gap: 4px; padding-inline: 1px; background: var(--surface-rail); }
  .mini .rail b { width: min(6px, 80%); height: 6px; opacity: .8; }
  .mini .rail b:first-child, .mini .side b:first-child { background: var(--mini); opacity: 1; }
  .mini .side { background: var(--surface-sidebar); }
  .mini .people { background: var(--surface-members); }
  .mini .chat { gap: 6px; padding-inline: 7px; }
  .mini.focus .chat { padding-inline: 18%; }
  .mini .chat b { width: 82%; }
  .mini .chat b:nth-child(2) { width: 56%; }
  .mini .chat b:nth-child(3) { width: 70%; }
  .mini .chat .box { width: 100%; height: 9px; margin-top: auto; background: var(--bg-4); border: 1px solid var(--border-strong); opacity: 1; }
  .rows { position: absolute; inset: 0; display: flex; flex-direction: column; justify-content: center; gap: 8px; padding: 0 12px; }
  .rows.compact { gap: 3px; }
  .rows i { height: 6px; background: linear-gradient(90deg, var(--brand) 0 7px, transparent 7px 12px, var(--text-muted) 12px); border-radius: 3px; opacity: .8; }
  .rows i:nth-child(even) { width: 72%; }
  .rows i:nth-child(3n) { width: 86%; }

  .locale-select { width: 100%; max-width: 420px; padding: 10px 12px; color: var(--text-primary); font-size: var(--text-sm); background: var(--bg-3); border: 1px solid var(--border); border-radius: var(--radius-surface); cursor: pointer; }
  .locale-select:hover:not(:disabled) { border-color: var(--border-strong); background: var(--bg-4); }
  .locale-select:disabled { opacity: .6; cursor: progress; }
  .look-btn:focus-visible { outline: 3px solid var(--text-primary); outline-offset: 2px; }
  .locale-select:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 3px; }

  /* Seven choices (the system and six themes): one row, or rows of four, or of two. */
  @media (max-width: 1040px) { .theme-options { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
  @media (max-width: 820px) {
    /* Lying cards, one under the other: the text sizes too, whose words would be cut in a column a quarter wide. */
    .layout-options, .density-options, .colour-vision-options, .text-size-options { grid-template-columns: minmax(0, 1fr); }
    .layout-btn { flex-direction: row; align-items: center; gap: 12px; padding: 8px; }
    .layout-btn .look-preview, .layout-options .look-preview { flex: none; width: 112px; height: 64px; }
    .text-size-options .look-preview { width: 64px; height: 48px; }
  }
  @media (max-width: 380px) {
    .theme-options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .layout-btn .look-preview, .layout-options .look-preview { width: 88px; }
    .text-size-options .look-preview { width: 56px; }
  }
  @media (forced-colors: active) { .look-btn.selected { outline: 2px solid Highlight; } }
  @media (prefers-reduced-motion: reduce) { .look-btn { transition: none; } }
  .form-group { margin-bottom: 0; }
</style>
