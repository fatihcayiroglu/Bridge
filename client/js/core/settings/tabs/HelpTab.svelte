<script lang="ts">
  // client/js/core/settings/tabs/HelpTab.svelte — help inside the app (directive 44: help center, FAQ, account recovery,
  // troubleshooting). Each answer names only what Bridge does today (docs/HELP.md is the same text for operators).
  import { t } from '../../i18n/reactive.svelte.ts';
  import type { SettingsStore } from '../stores/settingsStore';

  let { store }: { store: SettingsStore } = $props();

  const faq = $derived([
    { q: t('help_q_signin', 'I cannot sign in.'), a: t('help_a_signin', 'The sign-in form says why. After many attempts there is a wait, and it says how long. If you forgot your password, choose "Forgot your password?": a reset link goes to the recovery e-mail address you added under Security. With two-factor sign-in and no phone, use a backup code.') },
    { q: t('help_q_find', 'How do I find something quickly?'), a: t('help_a_find', 'Ctrl+K (Cmd+K on a Mac) opens channels, people and every part of the settings.') },
    { q: t('help_q_read', 'Who can read my messages?'), a: t('help_a_read', 'In an ordinary conversation, the people in it and, in principle, whoever runs the server. In a conversation marked as encrypted, only the people in it. Compare the code on both sides to be sure who is there.') },
    { q: t('help_q_old_e2ee', 'Why do I not see old encrypted messages on a new device?'), a: t('help_a_old_e2ee', 'A device can read only what was sent after it joined. Restore the backup with its key, or read them on the old device.') },
    { q: t('help_q_appeal', 'I was banned, removed or silenced by mistake.'), a: t('help_a_appeal', 'Open Decisions and appeals under Privacy within 30 days. Each decision can be appealed once, someone other than the first person decides, and the answer arrives there.') },
    { q: t('help_q_trouble', 'Somebody is bothering me.'), a: t('help_a_trouble', 'Block them, report the message from its menu, and choose under Privacy who may write to you.') },
    { q: t('help_q_data', 'How do I get my data, or delete my account?'), a: t('help_a_data', 'Under Privacy you can export your data or delete your account. Hand over communities you own first.') },
  ]);

  const recovery = $derived([
    t('help_rec_1', 'On the sign-in screen choose "Forgot your password?" and enter the e-mail address of your account. The answer is the same whether or not the address exists.'),
    t('help_rec_2', 'Open the link in the e-mail and choose a new password. The link works for one hour.'),
    t('help_rec_3', 'If you use two-factor sign-in and do not have your phone, sign in with one of your backup codes. Each code works once.'),
    t('help_rec_4', 'Once you are in, make new backup codes under Security and check which devices are signed in. Sign out the ones you do not know.'),
    t('help_rec_5', 'Without an e-mail address or a backup code, only the people who run your server can help, and they will ask you to prove the account is yours.'),
  ]);

  const troubles = $derived([
    { seen: t('help_t_mic', 'Nobody hears me'), look: t('help_t_mic_do', 'Microphone permission of the system, the chosen device under Voice and video, the microphone button, and whether you may speak in this channel.') },
    { seen: t('help_t_home', 'Calls connect only at home'), look: t('help_t_home_do', 'The server needs a relay (TURN) for some networks, and a company network may block it. Tell whoever runs your server.') },
    { seen: t('help_t_breaks', 'Sound breaks up, the picture is missing'), look: t('help_t_breaks_do', 'On a slow connection sound goes first and the picture waits. Turn the camera or screen sharing off.') },
    { seen: t('help_t_sending', 'Messages stay at "sending"'), look: t('help_t_sending_do', 'Check the connection. They go out by themselves when it is back.') },
    { seen: t('help_t_upload', 'Uploads fail'), look: t('help_t_upload_do', 'The file may be over the size limit of the server, or the server may be out of space.') },
    { seen: t('help_t_look', 'The app looks wrong or does not start'), look: t('help_t_look_do', 'Update the graphics driver, then reset the appearance under Appearance.') },
  ]);
</script>

<div class="tab-content help-tab" data-testid="help-tab">
  <div class="ui-card">
    <h3>{t('help_faq', 'Questions')}</h3>
    {#each faq as item (item.q)}
      <details class="help-item">
        <summary>{item.q}</summary>
        <p>{item.a}</p>
      </details>
    {/each}
  </div>

  <div class="ui-card">
    <h3>{t('help_recovery', 'Getting back into your account')}</h3>
    <ol class="help-steps">{#each recovery as step (step)}<li>{step}</li>{/each}</ol>
    <p class="field-note">{t('help_never_password', 'Nobody from Bridge or your server will ever ask for your password or a sign-in code.')}</p>
  </div>

  <div class="ui-card">
    <h3>{t('help_troubles', 'When something does not work')}</h3>
    <dl class="help-troubles">
      {#each troubles as row (row.seen)}<dt>{row.seen}</dt><dd>{row.look}</dd>{/each}
    </dl>
  </div>

  <div class="ui-card">
    <h3>{t('help_still', 'Still stuck?')}</h3>
    <p>{t('help_still_text', 'Send feedback and allow an answer: support sees it and can reply, and you see the answer under Privacy. Say what you did, what happened and what you expected. Do not include passwords or other people\'s messages.')}</p>
    <button type="button" class="btn btn-primary" onclick={() => store.setTab('privacy')}>{t('help_open_feedback', 'Send feedback')}</button>
  </div>
</div>

<style>
.help-tab { display: flex; flex-direction: column; gap: 12px; }
.help-item { border-top: 1px solid var(--border, rgba(120,120,255,0.18)); padding: 8px 0; }
.help-item summary { cursor: pointer; font-weight: 600; }
.help-item p { margin: 6px 0 0; }
.help-steps { margin: 0; padding-inline-start: 20px; display: flex; flex-direction: column; gap: 4px; }
.help-troubles { display: grid; grid-template-columns: minmax(8rem, max-content) 1fr; gap: 6px 14px; margin: 0; }
.help-troubles dt { font-weight: 600; }
.help-troubles dd { margin: 0; }
</style>
