<!-- client/js/core/settings/tabs/PrivacyTab.svelte -->
<!-- ADR-0002 Faz 1 — Gizlilik ayarları tabı.         -->
<!-- Sprint 54: PrivacyTab tamamlandı.                 -->

<script lang="ts">
  import { t } from '../../i18n/reactive.svelte.ts';
  import { onDestroy, onMount } from 'svelte';
  import { expectedFromPortablePreview, portableAccountId, verifiedPortablePreview, type PortableProfilePreview } from '../portable-profile-import';
  import { eraseLocalAccount } from '../../local-first/account-erasure';
  import { grantConsent, revokeConsent } from '../../consent-registry.ts';
  import { isConfirmedAccountDeletion } from '../../api-fetch';
  import type { SettingsStore } from '../stores/settingsStore';
  import { watchUnsaved } from '../unsaved.ts';
  import { BridgeRegistry } from '../../bridge-registry.js';
  import FilePick from '../../ui/FilePick.svelte';
  import TranscriptionSettings from '../../voice/transcription/TranscriptionSettings.svelte';
  import ParentalControls from '../ParentalControls.svelte';
  import FeedbackCard from '../FeedbackCard.svelte';
  let gameActivityOpen = $state(false);
  let listeningActivityOpen = $state(false);
  let gameSdkOpen = $state(false);
  let appealsOpen = $state(false);
  import { logout, readToken, showAuthMsg, updateUserPanel } from '../../auth-compat.js';
  let { store }: { store: SettingsStore } = $props();

  // ── State ─────────────────────────────────────────────────────────────────
  interface Me {
    dmPrivacy?: 'everyone' | 'friends' | 'none';
    presenceVisibility?: 'visible' | 'hidden';
    /** P7 B2: false for an SSO-only account (no password to type). */
    hasPassword?: boolean;
    companyAccount?: boolean;
    [key: string]: unknown;
  }
  const me = BridgeRegistry.get<() => Me | null>('getMe')?.() ?? null;
  let initialDm = $state(me?.dmPrivacy ?? 'everyone');
  let initialPresence = $state(me?.presenceVisibility ?? 'visible');
  let directMessages  = $state<'everyone' | 'friends' | 'none'>(me?.dmPrivacy ?? 'everyone');
  let onlineStatus    = $state(me?.presenceVisibility !== 'hidden');
  const dirty = $derived(directMessages !== initialDm || onlineStatus !== (initialPresence !== 'hidden'));
  // Parental controls: a guardian's lock keeps direct messages to friends or fewer (server/lib/guardians.ts).
  let dmLocked = $state(false);

  let saving  = $state(false);
  let saved   = $state(false);
  let error   = $state<string | null>(null);
  let exporting = $state(false);
  let aiAssistance = $state(Boolean(BridgeRegistry.call<boolean>('getAiAssistanceEnabled')));
  let savedResetTimer: ReturnType<typeof setTimeout> | null = null;

  function toggleAiAssistance(): void {
    aiAssistance = !aiAssistance;
    BridgeRegistry.call('setAiAssistanceEnabled', aiAssistance);
    const uid = typeof me?.id === 'string' ? me.id : typeof me?._id === 'string' ? me._id : null;
    if (uid) {
      if (aiAssistance) grantConsent(uid, 'ai_assistance');
      else revokeConsent(uid, 'ai_assistance');
    }
  }

  async function exportMyData(portable = false): Promise<void> {
    if (exporting) return;
    const apiFetch = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!apiFetch) { error = t("ui_veri_disa_aktarma_su_anda_kullanilamiyor", "Veri dışa aktarma şu anda kullanılamıyor."); return; }
    exporting = true;
    error = null;
    try {
      const response = await apiFetch(portable ? '/api/account/portable-export' : '/api/account/export');
      if (!response.ok) {
        error = response.status === 503
          ? t("ui_veri_disa_aktarma_bu_kurulumda_su_anda_kullanilamiyo", "Veri dışa aktarma bu kurulumda şu anda kullanılamıyor.")
          : t("ui_veriler_disa_aktarilamadi", "Veriler dışa aktarılamadı.");
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = portable
        ? `bridge-portable-identity-v1-${new Date().toISOString().slice(0, 10)}.json`
        : `bridge-personal-export-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      error = t("ui_veriler_disa_aktarilamadi", "Veriler dışa aktarılamadı.");
    } finally {
      exporting = false;
    }
  }

  // P7 C3: preview and apply are deliberately separate privileged actions.
  // The imported JSON stays ONLY in memory; a second explicit checkbox + typed
  // confirmation are required before sending a profile-only, guarded UPDATE.
  let previewingPortable = $state(false);
  let portablePreview = $state<PortableProfilePreview | null>(null);
  let portablePreviewError = $state(false);
  let portableApplyAck = $state(false);
  let portableApplyPhrase = $state('');
  let applyingPortable = $state(false);
  let portableApplyError = $state<string | null>(null);
  let portableApplySuccess = $state(false);
  let portableDocument = $state.raw<unknown | null>(null);
  let portableOwner = $state<string | null>(null);
  let portableRequestSeq = 0;

  const portableHasChanges = $derived(Boolean(portablePreview?.fields.some(field => field.changed)));
  const canApplyPortable = $derived(
    portablePreview !== null && portableDocument !== null && portableOwner !== null &&
    portableHasChanges && portableApplyAck && portableApplyPhrase.trim() === 'IMPORT' &&
    !previewingPortable && !applyingPortable,
  );

  function signedInPortableOwner(): string | null {
    return portableAccountId(BridgeRegistry.call('getMe'));
  }

  function resetPortableImport(): void {
    portableRequestSeq += 1;
    // Invalidate the previous in-flight request AND release the UI lock. Its
    // finally block checks the sequence and cannot affect a newer operation.
    previewingPortable = false;
    applyingPortable = false;
    portableDocument = null;
    portableOwner = null;
    portablePreview = null;
    portablePreviewError = false;
    portableApplyAck = false;
    portableApplyPhrase = '';
    portableApplyError = null;
    portableApplySuccess = false;
  }

  async function previewPortableFile(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || previewingPortable || applyingPortable) return;
    resetPortableImport();
    if (file.size > 16 * 1024) { portablePreviewError = true; return; }
    const apiFetch = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    const owner = signedInPortableOwner();
    if (!apiFetch || !owner) { portablePreviewError = true; return; }
    const seq = ++portableRequestSeq;
    previewingPortable = true;
    try {
      const content = JSON.parse(await file.text()) as unknown;
      if (seq !== portableRequestSeq || signedInPortableOwner() !== owner) return;
      const response = await apiFetch('/api/account/portable-import/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(content),
      });
      if (seq !== portableRequestSeq || signedInPortableOwner() !== owner) return;
      if (!response.ok) { portablePreviewError = true; return; }
      const result = verifiedPortablePreview(await response.json() as unknown, owner);
      if (seq !== portableRequestSeq || signedInPortableOwner() !== owner) return;
      if (!result) { portablePreviewError = true; return; }
      portableDocument = content;
      portableOwner = owner;
      portablePreview = result;
    } catch {
      if (seq === portableRequestSeq) portablePreviewError = true;
    } finally {
      if (seq === portableRequestSeq) previewingPortable = false;
    }
  }

  async function applyPortableProfile(): Promise<void> {
    if (applyingPortable || !canApplyPortable || !portablePreview || !portableDocument || !portableOwner) return;
    if (signedInPortableOwner() !== portableOwner) {
      resetPortableImport();
      portableApplyError = t('privacy_portable_account_changed', 'Hesap değişti. Dosyayı tekrar seçip önizleyin.');
      return;
    }
    const apiFetch = BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch');
    if (!apiFetch) { portableApplyError = t('privacy_portable_apply_error', 'Profil içe aktarılamadı. Yeniden deneyin.'); return; }
    const owner = portableOwner;
    const seq = ++portableRequestSeq;
    const body = {
      document: portableDocument,
      expected: expectedFromPortablePreview(portablePreview),
      targetUserId: owner, // server MUST reject if authentication changed during step-up
      confirm: 'APPLY_PORTABLE_PROFILE',
    };
    applyingPortable = true;
    portableApplyError = null;
    portableApplySuccess = false;
    try {
      const response = await apiFetch('/api/account/portable-import/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (seq !== portableRequestSeq || signedInPortableOwner() !== owner) return;
      if (response.status === 409) {
        resetPortableImport(); // stale preview must NEVER be resubmitted
        portableApplyError = t('privacy_portable_conflict', 'Profiliniz önizlemeden sonra değişti. Dosyayı yeniden seçin ve tekrar önizleyin.');
        return;
      }
      if (!response.ok) {
        portableApplyError = response.status === 403
          ? t('privacy_portable_proof_required', 'Güvenlik doğrulaması gerekli; işlem yapılmadı.')
          : t('privacy_portable_apply_error', 'Profil içe aktarılamadı. Yeniden deneyin.');
        return;
      }
      const result = await response.json() as { ok?: boolean; applied?: boolean; targetUserId?: string; version?: number };
      if (seq !== portableRequestSeq || signedInPortableOwner() !== owner) return;
      if (result.ok !== true || result.applied !== true || result.targetUserId !== owner || result.version !== 1) {
        resetPortableImport();
        portableApplyError = t('privacy_portable_apply_error', 'Profil içe aktarılamadı. Yeniden deneyin.');
        return;
      }
      // Reflect only the verified six fields after the server's confirmed
      // atomic write. Use a fresh object so Svelte's canonical identity owner
      // and the header/profile panel see the same state (no direct mutation
      // of the prior profile reference).
      const currentMe = BridgeRegistry.call<Record<string, unknown> | null>('getMe');
      if (currentMe && portableAccountId(currentMe) === owner) {
        const updatedMe = { ...currentMe };
        for (const field of portablePreview.fields) updatedMe[field.field] = field.proposed;
        if (BridgeRegistry.has('setMe')) BridgeRegistry.call('setMe', updatedMe);
        // The existing Profile tab still reads the legacy auth-compat
        // currentUser reference. Keep it in sync with AppState, but ONLY when
        // it belongs to the same authenticated account as the accepted write.
        const legacy = globalThis as typeof globalThis & {
          currentUser?: Record<string, unknown> | null;
          me?: Record<string, unknown> | null;
        };
        if (portableAccountId(legacy.currentUser) === owner) legacy.currentUser = updatedMe;
        if (portableAccountId(legacy.me) === owner) legacy.me = updatedMe;
        updateUserPanel(updatedMe as Parameters<typeof updateUserPanel>[0]);
      }
      resetPortableImport(); // NEVER leave a successful write armed for replay
      portableApplySuccess = true;
    } catch {
      if (seq === portableRequestSeq) portableApplyError = t('privacy_portable_apply_error', 'Profil içe aktarılamadı. Yeniden deneyin.');
    } finally {
      if (seq === portableRequestSeq) applyingPortable = false;
    }
  }

  function fieldName(field: string): string {
    switch (field) {
      case 'displayName': return t('mkt_pub_name', 'Görünen ad');
      case 'bio': return t('privacy_field_bio');
      case 'website': return t('privacy_field_website');
      case 'pronouns': return t('privacy_field_pronouns');
      case 'avatarColor': return t('privacy_field_avatar_color');
      case 'bannerColor': return t('privacy_field_banner_color');
      default: return field;
    }
  }

  let deletionAuthRevision = 0;
  onMount(() => {
    // A new login may replace the current account while Settings remains
    // mounted. Remove even a successfully previewed previous user's details.
    const onIdentityTransition = () => {
      deletionAuthRevision += 1;
      resetPortableImport();
      cancelDeletion();
    };
    document.addEventListener('bridge:auth-logout', onIdentityTransition);
    document.addEventListener('bridge:auth-success', onIdentityTransition);
    document.addEventListener('bridge:auth-transition', onIdentityTransition);
    return () => {
      document.removeEventListener('bridge:auth-logout', onIdentityTransition);
      document.removeEventListener('bridge:auth-success', onIdentityTransition);
      document.removeEventListener('bridge:auth-transition', onIdentityTransition);
    };
  });

  // ── Hesabı sil (Final21 Faz 19) ──────────────────────────────────────────
  // Sunucuda eksiksiz bir silme ucu ve ön denetim vardı (`DELETE /api/account`,
  // `GET /api/account/deletion-preflight`) ama istemcide HİÇBİR giriş noktası yoktu:
  // kişi hesabını üründen silemiyordu. Akış: ön denetim → sahiplik engeli varsa listelenir
  // (sessiz devir yok) → yoksa parola + açık onay → silme → oturum kapanır.
  interface DeletionBlocker { kind: string; id: string; name?: string; memberCount: number }
  type DeleteStage = 'closed' | 'checking' | 'blocked' | 'ready' | 'deleting';
  let deletionRequestSeq = 0;
  let deleteStage    = $state<DeleteStage>('closed');
  let blockers       = $state<DeletionBlocker[]>([]);
  let deletePassword = $state('');
  let deleteAck      = $state(false);
  let deleteError    = $state<string | null>(null);
  // P7 B2: an SSO-only account has no password to type. Its deletion is proven by
  // a recent sign-in (the step-up grant its SSO sign-in returned); otherwise the
  // step-up owner explains that signing in again is needed.
  const passwordless = me?.hasPassword === false;
  const canConfirmDelete = $derived(deleteStage === 'ready' && deleteAck && (passwordless || deletePassword.length > 0));

  function blockerText(b: DeletionBlocker): string {
    return b.kind === 'server'
      ? t('privacy_delete_blocker_server', undefined, { name: b.name ?? '', count: b.memberCount })
      : t('privacy_delete_blocker_group', undefined, { count: b.memberCount });
  }

  function deletionApi(): ((url: string, init?: RequestInit) => Promise<Response>) | null {
    return BridgeRegistry.get<(url: string, init?: RequestInit) => Promise<Response>>('apiFetch') ?? null;
  }

  async function startDeletion(): Promise<void> {
    const apiFetch = deletionApi();
    if (!apiFetch) { deleteError = t('privacy_delete_unavailable'); return; }
    const seq = ++deletionRequestSeq;
    deleteStage = 'checking';
    deleteError = null;
    try {
      const response = await apiFetch('/api/account/deletion-preflight');
      if (seq !== deletionRequestSeq) return;
      if (!response.ok) {
        deleteStage = 'closed';
        deleteError = response.status === 503 ? t('privacy_delete_unavailable') : t('privacy_delete_failed');
        return;
      }
      const body = await response.json() as { blockers?: DeletionBlocker[] };
      if (seq !== deletionRequestSeq) return;
      blockers = Array.isArray(body.blockers) ? body.blockers : [];
      deleteStage = blockers.length ? 'blocked' : 'ready';
    } catch {
      if (seq !== deletionRequestSeq) return;
      deleteStage = 'closed';
      deleteError = t('privacy_delete_failed');
    }
  }

  function cancelDeletion(): void {
    deletionRequestSeq += 1;
    deleteStage = 'closed';
    blockers = [];
    deletePassword = '';
    deleteAck = false;
    deleteError = null;
  }

  async function confirmDeletion(): Promise<void> {
    if (!canConfirmDelete) return;
    const apiFetch = deletionApi();
    if (!apiFetch) { deleteError = t('privacy_delete_unavailable'); return; }
    // Snapshot the identity before any await: live session revocation can clear
    // getMe before the successful DELETE acknowledgement reaches the browser.
    const accountId = signedInPortableOwner();
    if (!accountId) { cancelDeletion(); return; }
    const authRevision = deletionAuthRevision;
    const seq = ++deletionRequestSeq;
    // A stale callback may finish captured-account erasure, but must not clear
    // passwords, close forms or publish errors for a newer UI operation.
    const ownsDeletionUi = (): boolean => seq === deletionRequestSeq &&
      signedInPortableOwner() === accountId && deletionAuthRevision === authRevision;
    deleteStage = 'deleting';
    deleteError = null;
    try {
      const response = await apiFetch('/api/account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(passwordless ? { confirm: 'DELETE' } : { confirm: 'DELETE', password: deletePassword }),
      });
      if (response.ok || isConfirmedAccountDeletion(response)) {
        if (ownsDeletionUi()) deletePassword = '';
        // The server can revoke the deleted account's socket/session before
        // acknowledging DELETE. If that left us truly signed out, the login
        // form is already visible; do not hide confirmation behind a potentially
        // slow IndexedDB wipe. An active replacement account must never see it.
        const revokedBeforeWipe = signedInPortableOwner() === null && readToken() === null;
        if (revokedBeforeWipe) showAuthMsg(t('privacy_delete_done'), 'success');
        // P7: delete only the captured account's local-first data/keys. The
        // startup sweep resumes any incomplete wipe. Never sign out a
        // replacement account while this async operation is pending.
        await eraseLocalAccount(accountId);
        const currentOwner = signedInPortableOwner();
        if (currentOwner === accountId && deletionAuthRevision === authRevision) {
          logout();
          showAuthMsg(t('privacy_delete_done'), 'success');
        } else if (currentOwner === null && readToken() === null && !revokedBeforeWipe) {
          // Revocation may also arrive DURING local erasure.
          showAuthMsg(t('privacy_delete_done'), 'success');
        }
        return;
      }
      if (!ownsDeletionUi()) return;
      if (response.status === 409) {
        // Ön denetimden SONRA bir sunucu sahipliği oluşmuş olabilir.
        const body = await response.json().catch(() => ({})) as { blockers?: DeletionBlocker[] };
        if (!ownsDeletionUi()) return;
        blockers = Array.isArray(body.blockers) ? body.blockers : [];
        deletePassword = '';
        deleteStage = blockers.length ? 'blocked' : 'ready';
        if (!blockers.length) deleteError = t('privacy_delete_failed');
        return;
      }
      deleteStage = 'ready';
      deleteError = response.status === 400 ? t('privacy_delete_wrong_password')
        : response.status === 403 ? t('privacy_delete_needs_proof')
        : response.status === 503 ? t('privacy_delete_unavailable')
        : t('privacy_delete_failed');
    } catch {
      if (!ownsDeletionUi()) return;
      deleteStage = 'ready';
      deleteError = t('privacy_delete_failed');
    }
  }

  // ── Kaydet ────────────────────────────────────────────────────────────────
  async function save() {
    saving = true;
    error  = null;
    saved  = false;
    try {
      const ok = await store.save({
        dmPrivacy: directMessages,
        presenceVisibility: onlineStatus ? 'visible' : 'hidden',
      });

      if (ok) {
        const nextPresence = onlineStatus ? 'visible' : 'hidden';
        initialDm = directMessages;
        initialPresence = nextPresence;
        if (me) {
          me.dmPrivacy = directMessages;
          me.presenceVisibility = nextPresence;
        }
        saved = true;
        if (savedResetTimer) clearTimeout(savedResetTimer);
        savedResetTimer = setTimeout(() => { savedResetTimer = null; saved = false; }, 2000);
      } else {
        error = store.error ?? t('set_save_failed', 'Ayarlar kaydedilemedi.');
        store.setError?.(null);
      }
    } finally {
      saving = false;
    }
  }

  onMount(() => {
    // Shown or hidden from another device: this page follows unless something else was chosen here and not saved yet.
    const catchUp = () => {
      const now = BridgeRegistry.get<() => Me | null>('getMe')?.()?.presenceVisibility;
      if (!now || now === initialPresence) return;
      if (onlineStatus === (initialPresence !== 'hidden')) onlineStatus = now !== 'hidden';
      initialPresence = now;
    };
    document.addEventListener('bridge:me-changed', catchUp);
    const forget = watchUnsaved(() => dirty);
    return () => { document.removeEventListener('bridge:me-changed', catchUp); forget(); };
  });

  onDestroy(() => {
    resetPortableImport();
    cancelDeletion();
    if (savedResetTimer) { clearTimeout(savedResetTimer); savedResetTimer = null; }
  });
</script>

<section aria-labelledby="privacy-heading">
  <h2 id="privacy-heading" class="section-title">{t('ui_gizlilik')}</h2>

  <!-- ── DM izinleri ────────────────────────────────────────────────────── -->
  <div class="field-group">
    <label class="field-label" for="dm-perm">{t('markup_kimden_dm_alabilirim_6df19a8', "Kimden DM alabilirim")}</label>
    <select
      id="dm-perm"
      class="field-select"
      bind:value={directMessages}
      aria-describedby="dm-perm-note"
    >
      <option value="everyone" disabled={dmLocked}>{t('markup_herkes_20fc39a', "Herkes")}</option>
      <option value="friends">{t('priv_friends_only', 'Yalnızca arkadaşlar')}</option>
      <option value="none">{t('markup_kimse_57f657e', "Kimse")}</option>
    </select>
    <p id="dm-perm-note" class="field-note">
      {t('markup_bu_politika_yeni_dm_ve_grup_dm_baslangiclarinda__573738d', "Bu politika yeni DM ve grup DM başlangıçlarında sunucu tarafından uygulanır.")}
    </p>
  </div>

  <!-- Not a choice (owner decision M9 is open), so it is said and not drawn as a switch. -->
  <div class="toggle-row">
    <div class="toggle-info">
      <span class="toggle-title">{t('markup_okundu_bilgisi_67a0a02', "Okundu Bilgisi")}</span>
      <span class="toggle-desc" data-testid="read-receipts-state">{t('priv_read_unavailable')}</span>
    </div>
    <span class="ui-badge ui-badge--on">{t('priv_always_on')}</span>
  </div>

  <div class="toggle-row" role="group" aria-label={t('priv_online_label', 'Çevrimiçi durumu')}>
    <div class="toggle-info">
      <span class="toggle-title">{t('priv_online_status', 'Çevrimiçi Durumu')}</span>
      <span class="toggle-desc">{t('priv_online_allow', 'Başkalarının seni çevrimiçi görmesine izin ver')}</span>
    </div>
    <button
      class="toggle-btn"
      class:on={onlineStatus}
      role="switch" aria-checked={onlineStatus}
      aria-label={t('priv_online_label', 'Çevrimiçi durumu')}
      onclick={() => { onlineStatus = !onlineStatus; }}
    >
      <span class="toggle-knob"></span>
    </button>
  </div>

  <div class="toggle-row">
    <div class="toggle-info">
      <span class="toggle-title">{t('priv_anon_data', 'Anonim Kullanım Verisi')}</span>
      <span class="toggle-desc" data-testid="usage-data-state">{t('priv_analytics_unavail')}</span>
    </div>
    <span class="ui-badge">{t('priv_not_collected')}</span>
  </div>

  <ParentalControls ageBand={typeof me?.ageBand === 'string' ? me.ageBand : 'undeclared'} onLocks={(locks) => { dmLocked = locks.dmFriends; }} />
  <FeedbackCard />
  {#if dmLocked}
    <p class="field-note" data-testid="guardian-dm-locked">{t('guardian_dm_locked_note', 'Your guardian keeps direct messages to friends.')}</p>
  {/if}

  <section class="data-controls" aria-labelledby="privacy-control-heading">
    <h3 id="privacy-control-heading">{t("privacy_data_controls")}</h3>

    <div class="ui-card">
      <h3>{t('privacy_export_title')}</h3>
      <p class="ui-text">{t("privacy_export_hint")}</p>
      <ul class="holds" id="privacy-export-holds">
        <li><strong>{t('privacy_export_in')}</strong> {t('privacy_export_in_list')}</li>
        <li><strong>{t('privacy_export_out')}</strong> {t('privacy_export_out_list')}</li>
      </ul>
      <div class="ui-actions"><button type="button" class="ui-btn" data-testid="personal-export" aria-describedby="privacy-export-holds" disabled={exporting} aria-busy={exporting} onclick={() => void exportMyData()}>
        {exporting ? t("surface_haz_rlan_yor_aa7fb7") : t("surface_verilerimi_d_sa_aktar_86f34a")}
      </button></div>
    </div>

    <div class="ui-card">
      <h3>{t('privacy_portable_title')}</h3>
      <p class="ui-text" id="privacy-portable-holds">{t('privacy_portable_export_hint', 'Yalnızca profil alanlarını içerir; parola, e-posta ve mesajlar dahil değildir. Desteklenen profil alanları başka bir Bridge hesabına güvenli şekilde uygulanabilir; tam hesap ve topluluk taşıma henüz desteklenmiyor.')}</p>
      <div class="ui-actions"><button type="button" class="ui-btn" disabled={exporting} data-testid="portable-identity-export" aria-describedby="privacy-portable-holds"
              onclick={() => void exportMyData(true)}>
        {t('privacy_portable_export', 'Taşınabilir profilimi indir (JSON v1)')}
      </button></div>
    </div>

    <div class="ui-card">
    <h3>{t('privacy_import_title')}</h3>
    <p class="ui-text" id="privacy-import-hint">{t('privacy_import_hint')}</p>
    <FilePick id="portable-identity-file" label={t('privacy_portable_preview_select', 'Taşınabilir profil dosyasını önizle (JSON v1)')} accept=".json,application/json"
      testid="portable-identity-preview-file" describedby="privacy-import-hint" disabled={previewingPortable || applyingPortable} onpick={(event) => void previewPortableFile(event)} />
    {#if previewingPortable}
      <p class="field-note">{t('privacy_portable_preview_loading', 'Dosyanın bütünlüğü kontrol ediliyor…')}</p>
    {/if}
    {#if portablePreviewError}
      <p class="field-error" role="alert">{t('privacy_portable_preview_error', 'Dosya geçersiz, değiştirilmiş veya desteklenmeyen bir sürümde.')}</p>
    {/if}
    {#if portablePreview}
      <p class="field-note" role="status" data-testid="portable-identity-preview-ok">
        {t('privacy_portable_preview_result', 'Yalnızca önizleme: hesabınızda hiçbir değişiklik kaydedilmedi.')}
      </p>
      <ul class="field-note">
        {#each portablePreview.fields.filter(field => field.changed) as field (field.field)}
          <li>{fieldName(field.field)}: {field.current || '—'} → {field.proposed || '—'}</li>
        {/each}
      </ul>
      {#if portableHasChanges}
        <div class="field-group" data-testid="portable-identity-apply-panel">
          <p class="field-note" id="portable-import-risk">
            {t('privacy_portable_apply_warning', 'Bu işlem yalnızca görünen ad, biyografi, web sitesi, zamirler ve profil renklerini değiştirir. Kullanıcı adını, mesajları veya üyelikleri taşımaz.')}
          </p>
          <label class="field-label">
            <input type="checkbox" bind:checked={portableApplyAck} disabled={applyingPortable}
                   data-testid="portable-identity-apply-ack" />
            {t('privacy_portable_apply_ack', 'Önizlemedeki değişiklikleri kendi hesabıma uygulamak istediğimi onaylıyorum.')}
          </label>
          <label class="field-label" for="portable-import-phrase">
            {t('privacy_portable_apply_phrase', 'Onaylamak için IMPORT yazın.')}
          </label>
          <input class="ui-input" id="portable-import-phrase" autocomplete="off"
                 data-testid="portable-identity-apply-phrase" bind:value={portableApplyPhrase}
                 disabled={applyingPortable} aria-describedby="portable-import-risk" />
          <button class="ui-btn" type="button"
                  data-testid="portable-identity-apply"
                  disabled={!canApplyPortable}
                  onclick={() => void applyPortableProfile()}>
            {applyingPortable
              ? t('privacy_portable_applying', 'Profil uygulanıyor…')
              : t('privacy_portable_apply', 'Profil değişikliklerini uygula')}
          </button>
          <button class="ui-btn" type="button" disabled={applyingPortable}
                  data-testid="portable-identity-apply-cancel"
                  onclick={resetPortableImport}>
            {t('cancel', 'İptal')}
          </button>
        </div>
      {:else}
        <p class="field-note">{t('privacy_portable_no_changes', 'İçe aktarılacak profil farkı bulunamadı.')}</p>
      {/if}
    {/if}
    {#if portableApplyError}
      <p class="field-error" role="alert" data-testid="portable-identity-apply-error">{portableApplyError}</p>
    {/if}
    {#if portableApplySuccess}
      <p class="field-note" role="status" data-testid="portable-identity-apply-success">
        {t('privacy_portable_apply_success', 'Desteklenen profil alanları güncellendi. Güncel bilgileri görmek için profilinizi yeniden açın.')}
      </p>
    {/if}
    </div>
  </section>

  <div class="toggle-row" role="group" aria-label={t("privacy_ai_opt_in")}>
    <div class="toggle-info">
      <span class="toggle-title">{t("privacy_ai_opt_in")}</span>
      <span class="toggle-desc">{t('markup_ozetleme_ve_benzeri_ai_ozellikleri_icin_yerel_iz_994d61e', "Özetleme ve benzeri AI özellikleri için yerel izin. Varsayılan kapalıdır; bunu açmak tek başına veri göndermez.")}</span>
    </div>
    <button type="button" class="toggle-btn" class:on={aiAssistance} role="switch" aria-checked={aiAssistance}
            aria-label={t("privacy_ai_opt_in")}
            onclick={toggleAiAssistance}>
      <span class="toggle-knob"></span>
    </button>
  </div>
  <p class="field-note">{t('markup_ai_destegi_privacy_first_ve_opt_in_kalir_sunucu__a228a6d', "AI desteği privacy-first ve opt-in kalır. Sunucu özelliği ayrıca etkin değilse hiçbir AI çağrısı yapılmaz.")}</p>

  <!-- ── Kaydet ──────────────────────────────────────────────────────────── -->
  <div class="field-actions">
    <button
      class="ui-btn ui-btn--primary"
      disabled={saving || !dirty}
      onclick={save}
    >
      {#if saving}
        {t('ui_saving')}
      {:else if saved}
        ✓ {t('ui_saved')}
      {:else}
        {t('save')}
      {/if}
    </button>
    {#if error}
      <span class="field-error" role="alert">{error}</span>
    {/if}
  </div>

  <!-- ── Hesabı sil ─────────────────────────────────────────────────────── -->
  <div class="danger-card" aria-labelledby="delete-account-heading" data-testid="delete-account">
    <h3 id="delete-account-heading">{t('privacy_delete_title')}</h3>
    <p class="field-note" id="delete-account-hint">{t('privacy_delete_hint')}</p>

    {#if deleteStage === 'closed' || deleteStage === 'checking'}
      <button type="button" class="ui-btn ui-btn--danger" aria-describedby="delete-account-hint" data-testid="delete-account-start"
              disabled={deleteStage === 'checking'} onclick={() => void startDeletion()}>
        {deleteStage === 'checking' ? t('privacy_delete_checking') : t('privacy_delete_start')}
      </button>
    {:else if deleteStage === 'blocked'}
      <p class="field-note">{t('privacy_delete_blocked')}</p>
      <ul class="delete-blockers" data-testid="delete-account-blockers">
        {#each blockers as blocker (blocker.kind + blocker.id)}
          <li>{blockerText(blocker)}</li>
        {/each}
      </ul>
      <button type="button" class="ui-btn" data-testid="delete-account-cancel" onclick={cancelDeletion}>{t('cancel')}</button>
    {:else}
      <form class="delete-form" onsubmit={(e) => { e.preventDefault(); void confirmDeletion(); }}>
        {#if passwordless}
          <p class="field-note" data-testid="delete-account-sso-note">{me?.companyAccount ? t('privacy_delete_sso_note') : t('privacy_delete_passkey_note')}</p>
        {:else}
          <label class="field-label" for="delete-account-password">{t('privacy_delete_password')}</label>
          <input id="delete-account-password" class="ui-input" type="password" autocomplete="current-password"
                 bind:value={deletePassword} disabled={deleteStage === 'deleting'} data-testid="delete-account-password" />
        {/if}
        <label class="delete-ack">
          <input type="checkbox" bind:checked={deleteAck} disabled={deleteStage === 'deleting'} data-testid="delete-account-ack" />
          <span>{t('privacy_delete_ack')}</span>
        </label>
        <div class="delete-actions">
          <button type="submit" class="ui-btn ui-btn--danger-solid" disabled={!canConfirmDelete} data-testid="delete-account-confirm">
            {deleteStage === 'deleting' ? t('privacy_delete_deleting') : t('privacy_delete_confirm')}
          </button>
          <button type="button" class="ui-btn" disabled={deleteStage === 'deleting'} data-testid="delete-account-cancel" onclick={cancelDeletion}>{t('cancel')}</button>
        </div>
      </form>
    {/if}
    {#if deleteError}
      <p class="field-error" role="alert">{deleteError}</p>
    {/if}
  </div>
  <!-- P8-07: on-device transcription opt-in (off by default). -->
  <TranscriptionSettings />
  <!-- D10-13-03: one's own AI key, where the installation allows it. Loaded only with this tab. -->
  {#await import('../AiKeySettings.svelte') then mod}<mod.default />{/await}
  <div class="more">
  <!-- X-P8-D: game activity presence. Its code and its request load only when the user opens it. -->
  {#if gameActivityOpen}
    {#await import('../GameActivityControl.svelte') then mod}<mod.default />{/await}
  {:else}
    <button type="button" class="ui-btn" data-testid="game-activity-open" onclick={() => { gameActivityOpen = true; }}>{t('game_activity_title', 'Oyun etkinliği')}</button>
  {/if}
  <!-- P10-04: music presence, same lazy pattern (no request until opened). -->
  {#if listeningActivityOpen}
    {#await import('../ListeningActivityControl.svelte') then mod}<mod.default />{/await}
  {:else}
    <button type="button" class="ui-btn" data-testid="listening-activity-open" onclick={() => { listeningActivityOpen = true; }}>{t('listening_activity_title', 'Dinleme etkinliği')}</button>
  {/if}
  <!-- What moderators decided about this account, and appeals against it. -->
  {#if appealsOpen}
    {#await import('../AppealsControl.svelte') then mod}<mod.default />{/await}
  {:else}
    <button type="button" class="ui-btn" data-testid="appeals-open" onclick={() => { appealsOpen = true; }}>{t('appeals_title')}</button>
  {/if}
  <!-- X-P8-D: game SDK grants (tokens a game holds). Same lazy pattern; renders nothing when the flag is off. -->
  {#if gameSdkOpen}
    {#await import('../GameSdkGrantsControl.svelte') then mod}<mod.default />{/await}
  {:else}
    <button type="button" class="ui-btn" data-testid="sdk-grants-open" onclick={() => { gameSdkOpen = true; }}>{t('sdk_grants_title')}</button>
  {/if}
  </div>
</section>

<style>
  .section-title {
    font-size: var(--text-xl);
    font-weight: 700;
    margin: 0 0 24px;
    color: var(--text-primary, #e4e6eb);
  }

  .field-group   { margin-bottom: 24px; }

  /* Devre dışı bırakılmış kontrolün nedenini açıklayan not. */
  .field-note {
    margin: 6px 0 0;
    font-size: var(--text-xs, .75rem);
    line-height: 1.4;
    color: var(--text-muted, #8a91ad);
  }
  .field-select:disabled { opacity: .55; cursor: not-allowed; }

  .field-label {
    display: block;
    font-size: var(--text-sm);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-muted, #6d6f78);
    margin-bottom: 8px;
  }

  .field-select {
    width: 100%;
    max-width: 280px;
    padding: 10px 12px;
    border: 1px solid var(--border, color-mix(in srgb, var(--text-primary) 10%, transparent));
    border-radius: 6px;
    background: var(--bg-input);
    color: var(--text-primary, #e4e6eb);
    font-size: var(--text-base);
    outline: none;
    cursor: pointer;
    appearance: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' viewBox='0 0 12 8'%3E%3Cpath d='M1 1l5 5 5-5' stroke='%236d6f78' stroke-width='1.5' fill='none' stroke-linecap='round'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 12px center;
    padding-right: 36px;
  }

  .field-select:focus { border-color: var(--brand, #2d9cdb); }

  /* Toggle satırları */
  .toggle-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    padding: 14px 0;
    border-bottom: 1px solid color-mix(in srgb, var(--text-primary) 6%, transparent);
  }

  .toggle-info  { display: flex; flex-direction: column; gap: 2px; }
  .toggle-title { font-size: var(--text-base); font-weight: 500; color: var(--text-primary, #e4e6eb); }
  .toggle-desc  { font-size: var(--text-sm); color: var(--text-muted, #6d6f78); }

  .toggle-btn {
    position: relative;
    width: 44px;
    height: 24px;
    border: none;
    border-radius: 12px;
    background: var(--bg-input);
    cursor: pointer;
    transition: background 0.2s;
    flex-shrink: 0;
  }

  .toggle-btn.on  { background: var(--brand, #2d9cdb); }
  .toggle-btn:disabled { opacity: 0.5; cursor: not-allowed; }

  .toggle-knob {
    position: absolute;
    top: 2px; left: 2px;
    width: 20px; height: 20px;
    border-radius: 50%;
    background: var(--text-on-solid);
    transition: transform 0.2s;
  }

  .toggle-btn.on .toggle-knob { transform: translateX(20px); }

  /* Kaydet butonu */
  .field-actions { margin-top: 24px; display: flex; align-items: center; gap: 12px; }

  .field-error {
    font-size: var(--text-sm-p);
    color: var(--danger);
  }

  .data-controls { display: grid; gap: 12px; margin: 28px 0 20px; }
  .data-controls > h3 { margin: 0; font-size: var(--text-lg); color: var(--text-primary); }
  .holds { display: grid; gap: 4px; margin: 0; padding-inline-start: 18px; color: var(--text-2); font-size: calc(13.5px * var(--font-scale, 1)); line-height: 1.5; }
  .holds strong { color: var(--text-primary); }
  .more { display: grid; justify-items: start; gap: 8px; margin-top: 24px; }
  .more > :global(:not(button)) { justify-self: stretch; min-width: 0; }

  /* Hesabı sil — geri alınamaz eylem, diğer ayarlardan görsel olarak ayrılır. */
  .danger-card { margin-top: 32px; padding: 16px; border: 1px solid color-mix(in srgb, var(--danger) 45%, transparent); border-radius: var(--radius-surface); background: color-mix(in srgb, var(--danger) 6%, var(--bg-3)); }
  .danger-card h3 { margin: 0 0 4px; font-size: var(--text-base); color: var(--text-primary); }
  .danger-card .field-note { margin-bottom: 12px; }
  .delete-blockers { margin: 0 0 12px; padding-left: 20px; font-size: var(--text-sm-p); color: var(--text-primary); }
  .delete-form { display: flex; flex-direction: column; gap: 10px; max-width: 360px; }
  .delete-ack { display: flex; min-height: 24px; align-items: center; gap: 8px; font-size: var(--text-sm-p); color: var(--text-primary); cursor: pointer; }
  .delete-actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
