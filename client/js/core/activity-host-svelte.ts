// client/js/core/activity-host-svelte.ts
// Round 8 — ActivityHostPanel mount shim (ADR-0008 deseni)
// app.ts:159'daki ölü `initActivities` import'unun yerine gerçek konak gelir.
// Desen channel-stage-svelte.ts ile aynı: import edilince kendini `#voice-view`
// kabuğuna bağlar; `bridge:socket-ready` sonrası kesin bağlanır (socket
// kaydı bağlantı kurulduktan sonra yapılır — SocketManager.svelte:109).
import { mount, unmount } from 'svelte';
import ActivityHostPanel from './ActivityHostPanel.svelte';
import { createLogger } from './logger.ts';
const log = createLogger('ActivityHostShim');

let _instance: ReturnType<typeof mount> | null = null;

export function mountActivityHostPanel(target?: HTMLElement): void {
  if (_instance) return;
  // Activity konak paneli ses kanalı görünümünde yaşar (`#voice-view`,
  // index.html:381). VoicePanel/ChannelStagePanel ile aynı kabuk paylaşılır;
  // Svelte mount'ları ayrık düğüm ekler, çakışma olmaz. Kabuk yoksa gövdeye
  // düşülür — panel yine kayıtlarını yapar ve görünürlük koşullarına göre
  // render eder.
  const el = target ?? document.getElementById('voice-view') ?? (() => {
    const div = document.createElement('div');
    div.id = 'activity-host-root';
    document.body.appendChild(div);
    return div;
  })();
  _instance = mount(ActivityHostPanel, { target: el, props: {} });
  log.info('ActivityHostPanel mounted via shim');
}

export function unmountActivityHostPanel(): void {
  if (!_instance) return;
  const mounted = _instance;
  _instance = null;
  void unmount(mounted);
}

function bootstrap(): void {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => mountActivityHostPanel(), { once: true });
  } else {
    mountActivityHostPanel();
  }
}

// Socket kaydı yalnız bağlantı sonrası anlamlıdır; diğer shim'ler gibi
// `bridge:socket-ready` sinyalini bekleriz (bootstrap yine de DOM hazır olana
// kadar bekler — sinyal document DOMContentLoaded'den önce gelemeyecek kadar
// erken değişken değildir; çift mount `mountActivityHostPanel` içinde korunur).
document.addEventListener('bridge:socket-ready', () => bootstrap(), { once: true });
