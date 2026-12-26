// client/js/core/account-notice.ts — what the server says about the security of this account while the app is open.
// The history under Settings › Security keeps it; here it is only shown at once, with the way there.
import { BridgeRegistry } from './bridge-registry.ts';
import { accountNoticeText } from './settings/session-names.ts';
import { t } from './i18n/index.ts';

document.addEventListener('bridge:account-notice', (event) => {
  const text = accountNoticeText(event);
  // An open security page says it itself, beside the sessions, and needs nothing laid over it.
  if (!text || document.getElementById('tab-security')?.getAttribute('aria-selected') === 'true') return;
  BridgeRegistry.call('toast', text, 'warning', undefined, {
    label: t('sec_notice_open'),
    run: () => { BridgeRegistry.call('openSettingsModal', 'security'); },
  });
});
