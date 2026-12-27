<!-- client/js/core/voice/SpatialVoiceMap.svelte -->
<!--
  P8-06 / X-P8-D — spatial voice in a Bridge voice channel (opt-in, per device).
  Off: nothing is sent and remote voices play through the normal <audio> elements.
  On: this user appears on the channel's map (a position, never a real location), others who turned it on appear
  too, and every voice is panned and attenuated by distance on this device (spatial-voice.ts).
  The relay only works inside the voice room this connection joined (server/socket/handlers/voice-position.ts).
-->
<script lang="ts">
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import {
    SpatialAudioRouter, VOICE_MAP_SIZE, POSITION_SEND_INTERVAL_MS, clampPoint, initialPoint, mixFor,
    setSpatialEnabled, spatialEnabled, throttleLatest, voiceRange, setVoiceRange, VOICE_RANGE_VALUES,
    RADIO_TEAMS, RADIO_REFRESH_MS, RADIO_LEASE_MS, TEAM_RADIO_MIX, isRadioTeam, type RadioTeam, type MapPoint, type VoiceRange,
  } from './spatial-voice.ts';
  import { VOICE_OUTPUT_DEVICE_CHANGED } from '../voice-actions.ts';
  import { DEFAULT_FALLOFF } from '../../../staging/bridge-core/gaming/proximity-audio.ts';

  type SocketLike = {
    connected?: boolean;
    emit(event: string, payload: unknown): unknown;
    on(event: string, handler: (payload: unknown) => void): unknown;
    off?(event: string, handler: (payload: unknown) => void): unknown;
  };
  type RtcLike = { mediaSocket?: SocketLike; currentChannelId?: string | null; selectedSpeakerId?: string | null } | null;

  interface Props {
    getRtc: () => RtcLike;
    selfId: string;
    streams: Map<string, MediaStream>;
    userIdFor: (streamKey: string) => string | undefined;
    nameFor: (userId: string) => string;
    volumeFor: (streamKey: string) => number;
    deafened: boolean;
    /** True while remote voices play through this component (the caller mutes its <audio> elements). */
    active?: boolean;
    routerFactory?: () => SpatialAudioRouter;
    rebindIntervalMs?: number;
  }

  let {
    getRtc, selfId, streams, userIdFor, nameFor, volumeFor, deafened,
    active = $bindable(false),
    routerFactory = () => new SpatialAudioRouter(),
    rebindIntervalMs = 2000,
  }: Props = $props();

  // One router for the component's lifetime, created from the initial factory on purpose.
  const router = untrack(() => routerFactory());
  let enabled = $state(spatialEnabled());
  let range = $state<VoiceRange>(voiceRange());
  let channelId = $state<string | null>(null);
  let self = $state<MapPoint>(initialPoint(''));
  let others = $state<Map<string, MapPoint>>(new Map());
  let radioTeam = $state<RadioTeam | null>(null);
  let radioHeld = $state(false);
  let radioPeers = $state<Map<string, RadioTeam>>(new Map());
  const peerRadioLeases = new Map<string, ReturnType<typeof setTimeout>>();
  let radioHeartbeat: ReturnType<typeof setTimeout> | undefined;
  let radioSentAt = -Infinity;
  let routingReady = $state(false);
  let speaker = $state<string | null>(null);
  let bound: SocketLike | null = null;
  let positionGeneration = 0;

  const available = router.available;
  const radioLabels: Record<RadioTeam, string> = $derived({
    red: t('spatial_voice_radio_red'), blue: t('spatial_voice_radio_blue'),
    green: t('spatial_voice_radio_green'), gold: t('spatial_voice_radio_gold'),
  });

  function socket(): SocketLike | null { return bound?.connected === false ? null : bound; }
  function sendNow(point: MapPoint): void {
    if (channelId) socket()?.emit('voice:position', { channelId, x: point.x, y: point.y });
  }
  const sendThrottled = throttleLatest((generation: number) => {
    if (enabled && generation === positionGeneration) sendNow(self);
  }, POSITION_SEND_INTERVAL_MS);

  const onPosition = (raw: unknown): void => {
    const p = raw as { channelId?: unknown; userId?: unknown; x?: unknown; y?: unknown } | null;
    if (!enabled || !p || p.channelId !== channelId || typeof p.userId !== 'string' || p.userId === selfId) return;
    if (typeof p.x !== 'number' || typeof p.y !== 'number') return;
    others = new Map(others).set(p.userId, clampPoint({ x: p.x, y: p.y }));
  };
  const onClear = (raw: unknown): void => {
    const p = raw as { channelId?: unknown; userId?: unknown } | null;
    if (!p || p.channelId !== channelId || typeof p.userId !== 'string' || !others.has(p.userId)) return;
    const next = new Map(others); next.delete(p.userId); others = next;
  };
  const onRequest = (raw: unknown): void => {
    const p = raw as { channelId?: unknown } | null;
    if (enabled && p?.channelId === channelId) {
      sendNow(self);
      if (radioHeld && performance.now() - radioSentAt >= RADIO_REFRESH_MS) sendRadio();
    }
  };
  const onRadio = (raw: unknown): void => {
    const p = raw as { channelId?: unknown; userId?: unknown; team?: unknown; transmitting?: unknown } | null;
    if (!enabled || !p || p.channelId !== channelId || typeof p.userId !== 'string' || p.userId === selfId) return;
    const userId = p.userId;
    if (p.transmitting === true && isRadioTeam(p.team)) {
      clearTimeout(peerRadioLeases.get(userId));
      peerRadioLeases.set(userId, setTimeout(() => forgetRadioPeer(userId), RADIO_LEASE_MS));
      if (radioPeers.get(userId) !== p.team) radioPeers = new Map(radioPeers).set(userId, p.team);
    } else if (p.transmitting === false) {
      forgetRadioPeer(userId);
    }
  };
  function forgetRadioPeer(userId: string): boolean {
    clearTimeout(peerRadioLeases.get(userId));
    peerRadioLeases.delete(userId);
    if (!radioPeers.has(userId)) return false;
    const next = new Map(radioPeers);
    next.delete(userId);
    radioPeers = next;
    return true;
  }
  function clearRadioPeers(): void {
    for (const timer of peerRadioLeases.values()) clearTimeout(timer);
    peerRadioLeases.clear();
    radioPeers = new Map();
  }
  const onLeft = (raw: unknown): void => {
    const userId = (raw as { userId?: unknown } | null)?.userId;
    if (typeof userId !== 'string') return;
    const hadRadio = forgetRadioPeer(userId);
    if (!hadRadio && !others.has(userId)) return;
    onClear({ channelId, userId });
    // Another connection for the same account may still be in the room.
    if (channelId) socket()?.emit('voice:position:request', { channelId });
  };
  const onJoin = (raw: unknown): void => {
    const joined = (raw as { channelId?: unknown } | null)?.channelId;
    if (enabled && joined === channelId) announce();
  };
  const onDisconnect = (): void => {
    positionGeneration += 1;
    others = new Map();
    radioHeld = false;
    stopRadioHeartbeat();
    clearRadioPeers();
  };
  const handlers = [
    ['voice:position', onPosition], ['voice:position:clear', onClear], ['voice:position:request', onRequest],
    ['voice:peer-left', onLeft], ['sfu:peer-left', onLeft], ['voice:joined', onJoin], ['sfu:joined', onJoin],
    ['disconnect', onDisconnect], ['voice:radio', onRadio],
  ] as const;

  function refreshSpeaker(): void { speaker = getRtc()?.selectedSpeakerId ?? null; }

  function bind(): void {
    const rtc = getRtc();
    const s = rtc?.mediaSocket ?? null;
    const ch = rtc?.currentChannelId ?? null;
    speaker = rtc?.selectedSpeakerId ?? null;
    const changed = ch !== channelId || s !== bound;
    if (!changed) return;
    positionGeneration += 1;
    others = new Map();
    clearRadioPeers();
    if (ch !== channelId) {
      if (enabled && channelId) socket()?.emit('voice:position:clear', { channelId });
      clearRadio();
      channelId = ch;
    } else {
      // Release on the old connection before the replacement announces its current state.
      setRadioHeld(false);
    }
    if (s !== bound) {
      for (const [event, handler] of handlers) bound?.off?.(event, handler);
      bound = s;
      for (const [event, handler] of handlers) s?.on(event, handler);
    }
    if (enabled && channelId) announce();
  }

  function announce(): void {
    sendNow(self);
    if (radioTeam) sendRadio();
    if (channelId) socket()?.emit('voice:position:request', { channelId });
  }

  function sendRadio(): void {
    const target = socket();
    if (!channelId || !target) return;
    radioSentAt = performance.now();
    target.emit('voice:radio', { channelId, team: radioTeam, transmitting: radioTeam !== null && radioHeld });
  }
  function stopRadioHeartbeat(): void {
    clearTimeout(radioHeartbeat);
    radioHeartbeat = undefined;
  }
  function scheduleRadioHeartbeat(): void {
    radioHeartbeat = setTimeout(() => {
      if (!radioHeld) return;
      if (performance.now() - radioSentAt >= RADIO_REFRESH_MS - 1) sendRadio();
      scheduleRadioHeartbeat();
    }, RADIO_REFRESH_MS);
  }
  function clearRadio(): void {
    stopRadioHeartbeat();
    if (!radioTeam) return;
    radioTeam = null;
    radioHeld = false;
    sendRadio();
  }
  function changeRadioTeam(event: Event & { currentTarget: HTMLSelectElement }): void {
    const next = event.currentTarget.value;
    stopRadioHeartbeat();
    radioTeam = isRadioTeam(next) ? next : null;
    radioHeld = false;
    sendRadio();
  }
  function setRadioHeld(held: boolean): void {
    if (!enabled || !radioTeam || radioHeld === held) return;
    radioHeld = held;
    sendRadio();
    if (held) scheduleRadioHeartbeat();
    else stopRadioHeartbeat();
  }
  const endRadio = () => setRadioHeld(false);
  function onRadioPointer(event: PointerEvent & { currentTarget: HTMLButtonElement }): void {
    if (event.button !== 0 || !event.isPrimary) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setRadioHeld(true);
  }
  function onRadioKey(event: KeyboardEvent, held: boolean): void {
    if (event.key !== ' ' && event.key !== 'Enter') return;
    event.preventDefault();
    event.stopPropagation();
    if (held && event.repeat) return;
    setRadioHeld(held);
  }
  function onDocumentVisibility(): void {
    if (document.hidden) endRadio();
  }

  function toggle(): void {
    positionGeneration += 1;
    enabled = !enabled;
    setSpatialEnabled(enabled);
    if (enabled) { announce(); return; }
    if (channelId) socket()?.emit('voice:position:clear', { channelId });
    clearRadio();
    clearRadioPeers();
    others = new Map();
  }

  function moveTo(point: MapPoint): void {
    self = clampPoint(point);
    sendThrottled(positionGeneration);
  }
  function changeRange(event: Event & { currentTarget: HTMLSelectElement }): void {
    const selected = VOICE_RANGE_VALUES.find(value => String(value) === event.currentTarget.value);
    if (selected === undefined) return;
    range = selected;
    setVoiceRange(selected);
  }

  // ── Pointer and keyboard on the self dot ────────────────────────────────
  let mapEl: HTMLDivElement | undefined = $state();
  let dragging = false;
  function pointFromEvent(event: PointerEvent): MapPoint | null {
    const rect = mapEl?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    return { x: ((event.clientX - rect.left) / rect.width) * VOICE_MAP_SIZE, y: ((event.clientY - rect.top) / rect.height) * VOICE_MAP_SIZE };
  }
  function onPointerDown(event: PointerEvent): void {
    dragging = true;
    (event.currentTarget as Element & { setPointerCapture?(id: number): void }).setPointerCapture?.(event.pointerId);
  }
  function onPointerMove(event: PointerEvent): void {
    if (!dragging) return;
    const p = pointFromEvent(event);
    if (p) moveTo(p);
  }
  function onPointerUp(): void { dragging = false; }
  function onKey(event: KeyboardEvent): void {
    const step = event.shiftKey ? 100 : 25;
    const delta: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const d = delta[event.key];
    if (!d) return;
    event.preventDefault();
    moveTo({ x: self.x + d[0], y: self.y + d[1] });
  }

  // ── Mixing ──────────────────────────────────────────────────────────────
  $effect(() => {
    if (!enabled || !available || channelId === null || streams.size === 0) {
      router.close();
      routingReady = false;
      return;
    }
    const keys = new Set<string>();
    const falloff = { ...DEFAULT_FALLOFF, maxDistance: range };
    for (const [key, stream] of streams) {
      const uid = userIdFor(key);
      keys.add(key);
      const teammate = uid && radioTeam && radioPeers.get(uid) === radioTeam && !key.endsWith('::screen-audio');
      const mix = teammate ? TEAM_RADIO_MIX : mixFor(self, uid ? others.get(uid) ?? null : null, falloff);
      if (!router.set(key, stream, mix, volumeFor(key))) {
        routingReady = false;
        return;
      }
    }
    for (const key of router.keys()) if (!keys.has(key)) router.remove(key);
    routingReady = true;
  });

  $effect(() => {
    const target = speaker;
    const ready = routingReady && !deafened;
    active = false;
    router.enableOutput(false);
    if (!ready) return;
    let current = true;
    void router.preparePlayback(target).then(async (prepared) => {
      if (!current || !prepared) return;
      active = true;
      await tick();
      if (current) router.enableOutput(true);
    });
    return () => { current = false; };
  });

  $effect(() => { self = initialPoint(selfId); });

  // A self-rescheduling timeout (not setInterval): the panel's connection-quality poller is its only interval.
  let timer: ReturnType<typeof setTimeout> | undefined;
  let destroyed = false;
  function loop(): void {
    if (destroyed) return;
    bind();
    timer = setTimeout(loop, rebindIntervalMs);
  }
  onMount(() => {
    document.addEventListener(VOICE_OUTPUT_DEVICE_CHANGED, refreshSpeaker);
    loop();
  });
  onDestroy(() => {
    destroyed = true;
    positionGeneration += 1;
    if (timer) clearTimeout(timer);
    if (enabled && channelId) socket()?.emit('voice:position:clear', { channelId });
    clearRadio();
    clearRadioPeers();
    document.removeEventListener(VOICE_OUTPUT_DEVICE_CHANGED, refreshSpeaker);
    for (const [event, handler] of handlers) bound?.off?.(event, handler);
    router.close();
  });

  const pct = (v: number): string => `${(v / VOICE_MAP_SIZE) * 100}%`;
</script>

<svelte:window onblur={endRadio} />
<svelte:document onvisibilitychange={onDocumentVisibility} />

<section class="spatial-voice" data-testid="spatial-voice" aria-label={t('spatial_voice_title', 'Mekânsal ses')}>
  <div class="sv-head">
    <span>{t('spatial_voice_title', 'Mekânsal ses')}</span>
    <button type="button" class="sv-toggle" aria-pressed={enabled} disabled={!available} onclick={toggle} data-testid="spatial-voice-toggle">
      {enabled ? t('spatial_voice_on', 'Açık') : t('spatial_voice_off', 'Kapalı')}
    </button>
  </div>
  {#if !available}
    <p class="sv-help">{t('spatial_voice_unavailable', 'Bu tarayıcı mekânsal sesi desteklemiyor.')}</p>
  {:else if enabled}
    <p class="sv-help">{t('spatial_voice_help', 'Kendini haritada taşı: yakındakiler daha yüksek, yanındakiler o taraftan duyulur. Konumun yalnız bu ses kanalındakilere gider.')}</p>
    <label class="sv-help">
      {t('spatial_voice_range', 'Duyma mesafesi')}
      <select value={range} onchange={changeRange} data-testid="spatial-voice-range">
        {#each VOICE_RANGE_VALUES as meters (meters)}<option value={meters}>{meters} m</option>{/each}
      </select>
    </label>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div class="sv-map" bind:this={mapEl} onpointermove={onPointerMove} onpointerup={onPointerUp} onpointercancel={onPointerUp} data-testid="spatial-voice-map">
      {#each [...others] as [uid, point] (uid)}
        <span class="sv-dot" style:left={pct(point.x)} style:top={pct(point.y)} title={nameFor(uid)} data-testid="spatial-voice-peer" data-user={uid}>{nameFor(uid).slice(0, 1)}</span>
      {/each}
      <button type="button" class="sv-dot sv-self" style:left={pct(self.x)} style:top={pct(self.y)}
        aria-label={t('spatial_voice_self', 'Konumun ({x}, {y}). Ok tuşlarıyla taşı; Shift ile büyük adım.', { x: self.x, y: self.y })}
        onpointerdown={onPointerDown} onkeydown={onKey} data-testid="spatial-voice-self">●</button>
    </div>
    <label class="sv-help">
      {t('spatial_voice_radio_team')}
      <select value={radioTeam ?? ''} onchange={changeRadioTeam} data-testid="spatial-voice-radio-team">
        <option value="">{t('spatial_voice_off')}</option>
        {#each RADIO_TEAMS as team (team)}<option value={team}>{radioLabels[team]}</option>{/each}
      </select>
    </label>
    {#if radioTeam}
      <p class="sv-help" id="spatial-voice-radio-help">{t('spatial_voice_radio_help')}</p>
      <button type="button" class="sv-toggle" aria-describedby="spatial-voice-radio-help" aria-pressed={radioHeld}
        onpointerdown={onRadioPointer} onpointerup={endRadio} onpointercancel={endRadio} onlostpointercapture={endRadio}
        onkeydown={(event) => onRadioKey(event, true)} onkeyup={(event) => onRadioKey(event, false)} onblur={endRadio}
        data-testid="spatial-voice-radio-ptt">{t('spatial_voice_radio_hold')}</button>
    {/if}
  {/if}
</section>

<style>
  .spatial-voice { display: grid; gap: 6px; padding: 8px; border: 1px solid var(--border); border-radius: var(--radius-surface); background: var(--bg-1); }
  .sv-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--text-sm); font-weight: 700; }
  .sv-toggle { padding: 4px 10px; border: 1px solid var(--border); border-radius: var(--radius-control); background: var(--bg-3); color: var(--text-secondary); cursor: pointer; }
  .sv-toggle[aria-pressed='true'] { border-color: var(--brand); background: var(--brand-muted); color: var(--text-primary); }
  .sv-toggle:disabled { opacity: .55; cursor: not-allowed; }
  .sv-help { margin: 0; color: var(--text-muted); font-size: var(--text-xs); }
  .sv-map { position: relative; width: 100%; aspect-ratio: 1; max-width: 260px; border: 1px dashed var(--border-strong); border-radius: var(--radius-control); background: var(--bg-2); touch-action: none; }
  .sv-dot { position: absolute; display: grid; place-items: center; width: 22px; height: 22px; margin: -11px 0 0 -11px; border-radius: 50%; background: var(--bg-4, var(--bg-3)); color: var(--text-primary); font-size: calc(11px * var(--font-scale, 1)); font-weight: 700; }
  .sv-self { border: 2px solid var(--brand); background: var(--brand-muted); cursor: grab; padding: 0; }
  .sv-self:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
</style>
