<!-- client/js/core/studio/StudioPanel.svelte -->
<!--
  Bridge Studio (D10-18-02, -07, -11, -12, -13, -14, -16): a picture made of scenes and overlays, a sound mix with
  filters, sent to the voice channel as a screen share, and recordings that stay on this device until saved.
  Every screen, camera and sound input is asked for by the browser's own prompt when a person picks it; Studio asks
  for nothing on its own and stops every capture it started when it is closed with nothing live or recording.
-->
<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { t } from '../i18n/reactive.svelte.ts';
  import { focusTrap } from '../a11y/focusTrap.ts';
  import { BridgeRegistry } from '../bridge-registry.ts';
  import { getRtc } from '../globals.ts';
  import { offerNextShare } from '../media/screen-source.ts';
  import {
    LAYER_KINDS, MAX_LAYERS, MAX_SCENES, PLACES,
    addLayer, addScene, defaultScenes, duplicateScene, loadScenes, moveLayer, removeLayer, removeScene, renameScene,
    saveScenes, sourcesNeeded, updateLayer,
    type Layer, type LayerKind, type PlaceName, type Scene,
  } from './scenes.ts';
  import { startCompositor, type Compositor } from './compositor.ts';
  import { createMixer, type Mixer, type StripState } from './mixer.ts';
  import { CLIP_LENGTHS_S, fileName, recordingAvailable, saveTake, startRecording, startReplayBuffer, trimTake, trimmingAvailable, type ReplayBuffer, type Session, type Take } from './recorder.ts';

  const WIDTH = 1280;
  const HEIGHT = 720;
  const FPS = 30;

  let open = $state(false);
  let canvas = $state<HTMLCanvasElement | null>(null);
  let scenes = $state<Scene[]>([]);
  let programId = $state('');
  let editingId = $state('');
  let renaming = $state<string | null>(null);
  let renameText = $state('');
  let note = $state('');

  // Sources: each is asked for only when a person picks it.
  let screenStream = $state.raw<MediaStream | null>(null);
  let cameraStream = $state.raw<MediaStream | null>(null);
  let inputStream = $state.raw<MediaStream | null>(null);
  let screenSound = $state(true);
  const screenVideo = document.createElement('video');
  const cameraVideo = document.createElement('video');
  const images = new Map<string, HTMLImageElement>();
  for (const v of [screenVideo, cameraVideo]) { v.muted = true; v.playsInline = true; }

  let compositor: Compositor | null = null;
  let mixer: Mixer | null = null;
  let strips = $state<StripState[]>([]);
  let levels = $state<Record<string, number>>({});
  let meterTimer: ReturnType<typeof setInterval> | null = null;

  let live = $state(false);
  let liveTrack: MediaStreamTrack | null = null;
  let session = $state.raw<Session | null>(null);
  let separateVoice = $state(false);
  let voiceStream: MediaStream | null = null;
  let recordingTracks: MediaStream | null = null;
  let takes = $state<Take[]>([]);
  // D10-18-15: a clip buffer runs only after the person turns it on, and shows a badge while it does.
  let clipBuffer = $state.raw<ReplayBuffer | null>(null);
  let clipTracks: MediaStream | null = null;
  let clipLength = $state<number>(30);
  let clipBusy = $state(false);
  let trimming = $state<string | null>(null);
  let trimStart = $state(0);
  let trimEnd = $state(0);
  let trimBusy = $state(false);

  const canRecord = recordingAvailable();
  const canTrim = trimmingAvailable();

  const program = $derived(scenes.find((s) => s.id === programId) ?? scenes[0]);
  const editing = $derived(scenes.find((s) => s.id === editingId) ?? scenes[0]);
  const needed = $derived(sourcesNeeded(program));

  function persist(next: Scene[]): void { scenes = next; saveScenes(next); }

  function say(text: string): void { note = text; }

  function sceneNames() {
    return { screenAndCamera: t('st_scene_screen_camera'), camera: t('st_scene_camera'), brb: t('st_scene_brb'), brbText: t('st_scene_brb_text') };
  }

  // ── Opening and closing ──────────────────────────────────────────────────
  export function openStudio(): void {
    if (!scenes.length) {
      scenes = loadScenes(() => defaultScenes(sceneNames()));
      programId = scenes[0]!.id;
      editingId = programId;
    }
    open = true;
  }
  // The picture is drawn as soon as its canvas is there, and keeps being drawn while a share or a recording runs.
  $effect(() => { if (open && canvas) startDrawing(); });

  export function closeStudio(): void {
    open = false;
    // With nothing live or recording, nothing keeps running: every capture is let go and the camera light goes off.
    if (!live) stopClipBuffer();
    if (!live && !session) releaseEverything();
  }

  function startDrawing(): void {
    if (!canvas || compositor?.running) return;
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    compositor = startCompositor(canvas, () => ({ scene: program, sources: { screen: screenStream ? screenVideo : null, camera: cameraStream ? cameraVideo : null, images } }), FPS);
    meterTimer ??= setInterval(() => { if (mixer) levels = mixer.levels(); }, 120);
  }

  function stopTracks(stream: MediaStream | null): void { stream?.getTracks().forEach((track) => track.stop()); }

  function releaseEverything(): void {
    stopClipBuffer();
    compositor?.stop(); compositor = null;
    if (meterTimer) { clearInterval(meterTimer); meterTimer = null; }
    stopTracks(screenStream); screenStream = null; screenVideo.srcObject = null;
    stopTracks(cameraStream); cameraStream = null; cameraVideo.srcObject = null;
    stopTracks(inputStream); inputStream = null;
    stopTracks(voiceStream); voiceStream = null;
    mixer?.close(); mixer = null; strips = [];
    for (const image of images.values()) URL.revokeObjectURL(image.src);
    images.clear();
  }

  // ── Sources ──────────────────────────────────────────────────────────────
  function ensureMixer(): Mixer | null {
    if (mixer) return mixer;
    const Ctx = globalThis.AudioContext ?? (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    mixer = createMixer(new Ctx());
    return mixer;
  }

  function refreshStrips(): void { strips = mixer?.strips() ?? []; }

  async function pickScreen(): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: FPS } }, audio: screenSound });
      stopTracks(screenStream);
      mixer?.removeSource('screen');
      screenStream = stream;
      screenVideo.srcObject = stream;
      void screenVideo.play().catch(() => undefined);
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        if (screenStream !== stream) return;
        screenStream = null; screenVideo.srcObject = null; mixer?.removeSource('screen'); refreshStrips();
      });
      if (stream.getAudioTracks().length) { ensureMixer()?.addSource('screen', stream); refreshStrips(); }
      say(t('st_screen_on'));
    } catch {
      say(t('st_source_refused'));
    }
  }

  async function pickCamera(): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      stopTracks(cameraStream);
      cameraStream = stream;
      cameraVideo.srcObject = stream;
      void cameraVideo.play().catch(() => undefined);
      say(t('st_camera_on'));
    } catch {
      say(t('st_source_refused'));
    }
  }

  async function pickInput(): Promise<void> {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false });
      stopTracks(inputStream);
      mixer?.removeSource('input');
      inputStream = stream;
      ensureMixer()?.addSource('input', stream);
      refreshStrips();
      say(t('st_input_on'));
    } catch {
      say(t('st_source_refused'));
    }
  }

  function stopSource(which: 'screen' | 'camera' | 'input'): void {
    if (which === 'screen') { stopTracks(screenStream); screenStream = null; screenVideo.srcObject = null; mixer?.removeSource('screen'); }
    if (which === 'camera') { stopTracks(cameraStream); cameraStream = null; cameraVideo.srcObject = null; }
    if (which === 'input') { stopTracks(inputStream); inputStream = null; mixer?.removeSource('input'); }
    refreshStrips();
  }

  function stripName(id: string): string { return id === 'screen' ? t('st_strip_screen') : t('st_strip_input'); }

  // ── Scenes and layers ────────────────────────────────────────────────────
  function newScene(): void {
    const next = addScene(scenes, t('st_scene_new', undefined, { n: scenes.length + 1 }));
    persist(next);
    editingId = next[next.length - 1]!.id;
  }

  function startRename(scene: Scene): void { renaming = scene.id; renameText = scene.name; }
  function finishRename(): void { if (renaming) persist(renameScene(scenes, renaming, renameText)); renaming = null; }

  function deleteScene(scene: Scene): void {
    const next = removeScene(scenes, scene.id);
    persist(next);
    if (!next.some((s) => s.id === programId)) programId = next[0]!.id;
    if (!next.some((s) => s.id === editingId)) editingId = programId;
  }

  function show(scene: Scene): void { programId = scene.id; say(t('st_showing', undefined, { name: scene.name })); }

  const KIND_WORDS: Record<LayerKind, string> = $derived({
    screen: t('st_layer_screen'), camera: t('st_layer_camera'), color: t('st_layer_color'), text: t('st_layer_text'), image: t('st_layer_image'),
  });
  const PLACE_WORDS: Record<PlaceName, string> = $derived({
    full: t('st_place_full'), topLeft: t('st_place_top_left'), topRight: t('st_place_top_right'), bottomLeft: t('st_place_bottom_left'),
    bottomRight: t('st_place_bottom_right'), lowerThird: t('st_place_lower_third'), title: t('st_place_title'), left: t('st_place_left'), right: t('st_place_right'),
  });

  function add(kind: LayerKind): void {
    if (!editing) return;
    const rect = { ...(kind === 'text' ? PLACES.lowerThird : kind === 'camera' || kind === 'image' ? PLACES.bottomRight : PLACES.full) };
    persist(addLayer(scenes, editing.id, { kind, rect, visible: true, ...(kind === 'text' ? { text: t('st_layer_text_default') } : {}) }));
  }

  function placeOf(layer: Layer): PlaceName | '' {
    const found = (Object.keys(PLACES) as PlaceName[]).find((name) => {
      const p = PLACES[name]!;
      return Math.abs(p.x - layer.rect.x) < 0.005 && Math.abs(p.y - layer.rect.y) < 0.005 && Math.abs(p.w - layer.rect.w) < 0.005 && Math.abs(p.h - layer.rect.h) < 0.005;
    });
    return found ?? '';
  }

  function change(layer: Layer, patch: Partial<Omit<Layer, 'id' | 'kind'>>): void {
    if (editing) persist(updateLayer(scenes, editing.id, layer.id, patch));
  }

  function choosePicture(layer: Layer, event: Event): void {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (!file || !file.type.startsWith('image/')) return;
    const old = images.get(layer.id);
    if (old) URL.revokeObjectURL(old.src);
    const image = new Image();
    image.src = URL.createObjectURL(file);
    images.set(layer.id, image);
    // Only the file's name is kept with the scene; the picture stays in this visit and is not uploaded.
    change(layer, { text: file.name });
  }

  // ── Sending ──────────────────────────────────────────────────────────────
  function programStream(): MediaStream | null {
    if (!canvas || typeof canvas.captureStream !== 'function') return null;
    // A browser that cannot capture a canvas, or refuses it, gives no program: the share or the recording says so
    // instead of failing without a word.
    let video: MediaStreamTrack | undefined;
    try { video = canvas.captureStream(FPS).getVideoTracks()[0]; } catch { return null; }
    if (!video) return null;
    const sound = mixer?.output() ?? null;
    return new MediaStream(sound ? [video, sound] : [video]);
  }

  async function goLive(): Promise<void> {
    const rtc = getRtc() as { startScreenShare?(q: string, a: boolean): Promise<boolean>; screenSharing?: boolean; isInVoice?(): boolean } | null;
    if (!rtc?.startScreenShare || rtc.isInVoice?.() === false) { say(t('st_live_needs_voice')); return; }
    if (rtc.screenSharing) { say(t('st_live_already')); return; }
    const stream = programStream();
    if (!stream) { say(t('st_live_failed')); return; }
    offerNextShare(stream);
    const ok = await rtc.startScreenShare('1080p', stream.getAudioTracks().length > 0);
    if (!ok) { offerNextShare(null); stopTracks(stream); say(t('st_live_failed')); return; }
    live = true;
    liveTrack = stream.getVideoTracks()[0] ?? null;
    // The share ends its own way too (the voice panel's Stop, leaving the channel): Studio follows.
    liveTrack?.addEventListener('ended', () => { live = false; liveTrack = null; if (!open && !session) releaseEverything(); });
    say(t('st_live_on'));
  }

  function stopLive(): void {
    const rtc = getRtc() as { stopScreenShare?(): void } | null;
    rtc?.stopScreenShare?.();
    liveTrack?.stop();
    live = false;
    liveTrack = null;
    say(t('st_live_off'));
  }

  // ── Recording ────────────────────────────────────────────────────────────
  async function record(): Promise<void> {
    const stream = programStream();
    if (!stream) { say(t('st_rec_failed')); return; }
    if (separateVoice) {
      try { voiceStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false }); } catch { voiceStream = null; say(t('st_rec_no_voice')); }
    }
    const started = startRecording(stream, voiceStream);
    if (!started) { stopTracks(stream); say(t('st_rec_failed')); return; }
    session = started;
    recordingTracks = stream;
    say(t('st_rec_on'));
  }

  async function stopRecording(): Promise<void> {
    if (!session) return;
    const done = await session.stop();
    session = null;
    stopTracks(recordingTracks); recordingTracks = null;
    stopTracks(voiceStream); voiceStream = null;
    takes = [...done, ...takes];
    say(t('st_rec_off', undefined, { n: done.length }));
    if (!open && !live) releaseEverything();
  }

  // ── Clips ────────────────────────────────────────────────────────────────
  function startClipBuffer(): void {
    if (clipBuffer) return;
    const stream = programStream();
    if (!stream) { say(t('st_rec_failed')); return; }
    const started = startReplayBuffer(stream, clipLength);
    if (!started) { stopTracks(stream); say(t('st_rec_failed')); return; }
    clipBuffer = started;
    clipTracks = stream;
    say(t('st_clip_on', undefined, { n: clipLength }));
  }

  function stopClipBuffer(): void {
    if (!clipBuffer) return;
    clipBuffer.stop();
    clipBuffer = null;
    stopTracks(clipTracks); clipTracks = null;
  }

  async function takeClip(): Promise<void> {
    if (!clipBuffer || clipBusy) return;
    clipBusy = true;
    const clip = await clipBuffer.clip();
    clipBusy = false;
    if (!clip) { say(t('st_clip_failed')); return; }
    takes = [clip, ...takes];
    say(t('st_clip_done', undefined, { n: Math.round(clip.durationMs / 1000) }));
  }

  /** Puts a clip in the message box of the open channel; the person sends it from there, or not. */
  function sendClip(take: Take): void {
    const file = new File([take.blob], fileName(take, WORDS), { type: take.mimeType });
    const attached = BridgeRegistry.call<boolean>('attachFile', file);
    say(attached ? t('st_clip_attached') : t('st_clip_not_attached'));
  }

  const WORDS = $derived({ recording: t('st_file_recording'), voice: t('st_file_voice'), clip: t('st_file_clip') });

  function save(take: Take): void { saveTake(take, fileName(take, WORDS)); }
  function forget(take: Take): void { takes = takes.filter((x) => x.id !== take.id); if (trimming === take.id) trimming = null; }

  function startTrim(take: Take): void { trimming = take.id; trimStart = 0; trimEnd = Math.round(take.durationMs / 100) / 10; }

  async function makeTrim(take: Take): Promise<void> {
    trimBusy = true;
    say(t('st_trim_working'));
    const copy = await trimTake(take, trimStart * 1000, trimEnd * 1000);
    trimBusy = false;
    if (!copy) { say(t('st_trim_failed')); return; }
    takes = [copy, ...takes];
    trimming = null;
    say(t('st_trim_done'));
  }

  function duration(ms: number): string {
    const s = Math.round(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function meterWidth(db: number | undefined): number { return Math.round(Math.min(1, Math.max(0, ((db ?? -100) + 60) / 60)) * 100); }

  function onKey(event: KeyboardEvent): void { if (open && event.key === 'Escape') { event.stopPropagation(); closeStudio(); } }

  onMount(() => {
    BridgeRegistry.register('openStudio', openStudio);
    BridgeRegistry.register('closeStudio', closeStudio);
  });
  onDestroy(() => {
    BridgeRegistry.unregister('openStudio');
    BridgeRegistry.unregister('closeStudio');
    if (session) void stopRecording();
    if (live) stopLive();
    releaseEverything();
  });
</script>

{#if open || live || session || clipBuffer}
<div class="studio-overlay" class:studio-hidden={!open} hidden={!open} data-testid="studio">
  <div class="studio" role="dialog" aria-modal="true" aria-labelledby="studio-title" use:focusTrap onkeydown={onKey} tabindex="-1">
    <header class="studio-head">
      <h2 id="studio-title">{t('st_title')}</h2>
      {#if live}<span class="studio-badge live" data-testid="studio-live">{t('st_badge_live')}</span>{/if}
      {#if session}<span class="studio-badge rec" data-testid="studio-rec">{t('st_badge_rec')}</span>{/if}
      {#if clipBuffer}<span class="studio-badge rec" data-testid="studio-clip-badge" title={t('st_clip_badge_hint', undefined, { n: clipLength })}>{t('st_badge_clip')}</span>{/if}
      <button type="button" class="btn btn-sm studio-close" onclick={closeStudio} aria-label={t('st_close')} data-testid="studio-close">✕</button>
    </header>

    <div class="studio-body">
      <section class="studio-stage" aria-label={t('st_preview')}>
        <canvas bind:this={canvas} class="studio-canvas" aria-label={t('st_preview_aria', undefined, { name: program?.name ?? '' })} data-testid="studio-canvas"></canvas>
        {#if (needed.screen && !screenStream) || (needed.camera && !cameraStream)}
          <p class="studio-hint">{needed.screen && !screenStream ? t('st_needs_screen') : t('st_needs_camera')}</p>
        {/if}
        <div class="studio-send">
          {#if live}
            <button type="button" class="btn btn-danger" onclick={stopLive} data-testid="studio-stop-live">{t('st_stop_live')}</button>
          {:else}
            <button type="button" class="btn btn-primary" onclick={() => void goLive()} data-testid="studio-go-live">{t('st_go_live')}</button>
          {/if}
          {#if canRecord}
            {#if session}
              <button type="button" class="btn btn-danger" onclick={() => void stopRecording()} data-testid="studio-stop-rec">{t('st_stop_rec')}</button>
            {:else}
              <button type="button" class="btn" onclick={() => void record()} data-testid="studio-rec-start">{t('st_rec')}</button>
              <label class="studio-check"><input type="checkbox" bind:checked={separateVoice} data-testid="studio-separate-voice" /> {t('st_separate_voice')}</label>
            {/if}
          {/if}
        </div>
        {#if canRecord}
          <div class="studio-send" data-testid="studio-clips">
            {#if clipBuffer}
              <button type="button" class="btn btn-primary" onclick={() => void takeClip()} disabled={clipBusy} data-testid="studio-clip">{t('st_clip_take')}</button>
              <button type="button" class="btn" onclick={() => { stopClipBuffer(); say(t('st_clip_off')); }} data-testid="studio-clip-off">{t('st_clip_stop')}</button>
            {:else}
              <button type="button" class="btn" onclick={startClipBuffer} data-testid="studio-clip-on">{t('st_clip_start')}</button>
              <label>{t('st_clip_length')}
                <select bind:value={clipLength} data-testid="studio-clip-length">
                  {#each CLIP_LENGTHS_S as n (n)}<option value={n}>{t('st_clip_seconds', undefined, { n })}</option>{/each}
                </select>
              </label>
            {/if}
          </div>
          <p class="studio-hint">{t('st_clip_hint')}</p>
        {/if}
        <p class="studio-consent">{t('st_consent')}</p>
        <p class="studio-note" role="status" aria-live="polite" data-testid="studio-note">{note}</p>
      </section>

      <section class="studio-side">
        <h3>{t('st_scenes')}</h3>
        <ul class="studio-scenes">
          {#each scenes as scene (scene.id)}
            <li class:editing={scene.id === editing?.id}>
              {#if renaming === scene.id}
                <input class="studio-rename" bind:value={renameText} aria-label={t('st_rename_aria')} data-testid="studio-rename-input"
                       onkeydown={(e) => { if (e.key === 'Enter') finishRename(); if (e.key === 'Escape') { e.stopPropagation(); renaming = null; } }} onblur={finishRename} />
              {:else}
                <button type="button" class="studio-scene" aria-pressed={scene.id === program?.id} onclick={() => { editingId = scene.id; }}
                        data-testid="studio-scene">{scene.name}</button>
              {/if}
              <span class="studio-scene-tools">
                <button type="button" class="btn btn-sm" onclick={() => show(scene)} disabled={scene.id === program?.id} aria-label={t('st_show_aria', undefined, { name: scene.name })}>{t('st_show')}</button>
                <button type="button" class="btn btn-sm btn-quiet" onclick={() => startRename(scene)} aria-label={t('st_rename_aria')}>{t('st_rename')}</button>
                <button type="button" class="btn btn-sm btn-quiet" onclick={() => persist(duplicateScene(scenes, scene.id, t('st_copy_of', undefined, { name: scene.name })))}
                        disabled={scenes.length >= MAX_SCENES} aria-label={t('st_duplicate_aria', undefined, { name: scene.name })}>{t('st_duplicate')}</button>
                <button type="button" class="btn btn-sm btn-quiet" onclick={() => deleteScene(scene)} disabled={scenes.length <= 1}
                        aria-label={t('st_remove_scene_aria', undefined, { name: scene.name })}>{t('st_remove')}</button>
              </span>
            </li>
          {/each}
        </ul>
        <button type="button" class="btn btn-sm" onclick={newScene} disabled={scenes.length >= MAX_SCENES} data-testid="studio-add-scene">{t('st_add_scene')}</button>

        {#if editing}
          <h3>{t('st_layers_of', undefined, { name: editing.name })}</h3>
          <ul class="studio-layers">
            {#each [...editing.layers].reverse() as layer (layer.id)}
              <li class="studio-layer" data-kind={layer.kind}>
                <label class="studio-check"><input type="checkbox" checked={layer.visible} onchange={(e) => change(layer, { visible: (e.currentTarget as HTMLInputElement).checked })} /> {KIND_WORDS[layer.kind]}</label>
                <select aria-label={t('st_place_aria')} value={placeOf(layer)} onchange={(e) => { const name = (e.currentTarget as HTMLSelectElement).value as PlaceName; if (PLACES[name]) change(layer, { rect: { ...PLACES[name]! } }); }}>
                  {#if !placeOf(layer)}<option value="">{t('st_place_own')}</option>{/if}
                  {#each Object.keys(PLACES) as name (name)}<option value={name}>{PLACE_WORDS[name as PlaceName]}</option>{/each}
                </select>
                {#if layer.kind === 'text'}
                  <input class="studio-text" value={layer.text} maxlength="120" aria-label={t('st_text_aria')} onchange={(e) => change(layer, { text: (e.currentTarget as HTMLInputElement).value })} />
                {/if}
                {#if layer.kind === 'text' || layer.kind === 'color'}
                  <input type="color" value={layer.color} aria-label={t('st_color_aria')} onchange={(e) => change(layer, { color: (e.currentTarget as HTMLInputElement).value })} />
                {/if}
                {#if layer.kind === 'image'}
                  <label class="btn btn-sm">{layer.text ? t('st_picture_change', undefined, { name: layer.text }) : t('st_picture_choose')}<input type="file" accept="image/*" hidden onchange={(e) => choosePicture(layer, e)} /></label>
                {/if}
                <span class="studio-layer-tools">
                  <button type="button" class="btn btn-sm btn-quiet" onclick={() => persist(moveLayer(scenes, editing!.id, layer.id, 1))} aria-label={t('st_forward_aria')}>↑</button>
                  <button type="button" class="btn btn-sm btn-quiet" onclick={() => persist(moveLayer(scenes, editing!.id, layer.id, -1))} aria-label={t('st_backward_aria')}>↓</button>
                  <button type="button" class="btn btn-sm btn-quiet" onclick={() => persist(removeLayer(scenes, editing!.id, layer.id))} aria-label={t('st_remove_layer_aria', undefined, { kind: KIND_WORDS[layer.kind] })}>{t('st_remove')}</button>
                </span>
              </li>
            {/each}
          </ul>
          <div class="studio-add">
            {#each LAYER_KINDS as kind (kind)}
              <button type="button" class="btn btn-sm" onclick={() => add(kind)} disabled={editing.layers.length >= MAX_LAYERS} data-testid="studio-add-{kind}">+ {KIND_WORDS[kind]}</button>
            {/each}
          </div>
        {/if}

        <h3>{t('st_sources')}</h3>
        <div class="studio-sources">
          <span>{t('st_layer_screen')}</span>
          {#if screenStream}<button type="button" class="btn btn-sm" onclick={() => stopSource('screen')}>{t('st_stop_source')}</button>{:else}
            <button type="button" class="btn btn-sm" onclick={() => void pickScreen()} data-testid="studio-pick-screen">{t('st_pick_screen')}</button>
            <label class="studio-check"><input type="checkbox" bind:checked={screenSound} /> {t('st_with_sound')}</label>{/if}
          <span>{t('st_layer_camera')}</span>
          {#if cameraStream}<button type="button" class="btn btn-sm" onclick={() => stopSource('camera')}>{t('st_stop_source')}</button>{:else}
            <button type="button" class="btn btn-sm" onclick={() => void pickCamera()} data-testid="studio-pick-camera">{t('st_pick_camera')}</button>{/if}
          <span>{t('st_strip_input')}</span>
          {#if inputStream}<button type="button" class="btn btn-sm" onclick={() => stopSource('input')}>{t('st_stop_source')}</button>{:else}
            <button type="button" class="btn btn-sm" onclick={() => void pickInput()} data-testid="studio-pick-input">{t('st_pick_input')}</button>{/if}
        </div>

        <h3>{t('st_mixer')}</h3>
        {#if strips.length === 0}<p class="studio-hint">{t('st_mixer_empty')}</p>{/if}
        {#each strips as strip (strip.id)}
          <fieldset class="studio-strip" data-testid="studio-strip-{strip.id}">
            <legend>{stripName(strip.id)}</legend>
            <div class="studio-meter" role="meter" aria-valuemin="-60" aria-valuemax="0" aria-valuenow={Math.round(Math.max(-60, levels[strip.id] ?? -100))} aria-label={t('st_level_aria', undefined, { name: stripName(strip.id) })}><i style:width="{meterWidth(levels[strip.id])}%"></i></div>
            <label>{t('st_volume')} <input type="range" min="0" max="200" step="5" value={Math.round(strip.gain * 100)} oninput={(e) => { mixer?.setGain(strip.id, Number((e.currentTarget as HTMLInputElement).value) / 100); refreshStrips(); }} /></label>
            <label class="studio-check"><input type="checkbox" checked={strip.muted} onchange={(e) => { mixer?.setMuted(strip.id, (e.currentTarget as HTMLInputElement).checked); refreshStrips(); }} /> {t('st_mute')}</label>
            <label class="studio-check"><input type="checkbox" checked={strip.filters.lowCut} onchange={(e) => { mixer?.setFilters(strip.id, { lowCut: (e.currentTarget as HTMLInputElement).checked }); refreshStrips(); }} /> {t('st_low_cut')}</label>
            <label class="studio-check"><input type="checkbox" checked={strip.filters.compressor} onchange={(e) => { mixer?.setFilters(strip.id, { compressor: (e.currentTarget as HTMLInputElement).checked }); refreshStrips(); }} /> {t('st_compressor')}</label>
            <label class="studio-check"><input type="checkbox" checked={strip.filters.gate !== null} onchange={(e) => { mixer?.setFilters(strip.id, { gate: (e.currentTarget as HTMLInputElement).checked ? -50 : null }); refreshStrips(); }} /> {t('st_gate')}</label>
            {#if strip.filters.gate !== null}
              <label>{t('st_gate_level', undefined, { db: strip.filters.gate })} <input type="range" min="-80" max="0" step="2" value={strip.filters.gate} oninput={(e) => { mixer?.setFilters(strip.id, { gate: Number((e.currentTarget as HTMLInputElement).value) }); refreshStrips(); }} /></label>
            {/if}
            {#each (['low', 'mid', 'high'] as const) as band (band)}
              <label>{t(band === 'low' ? 'st_eq_low' : band === 'mid' ? 'st_eq_mid' : 'st_eq_high')} {strip.filters.eq[band]} dB
                <input type="range" min="-12" max="12" step="1" value={strip.filters.eq[band]} oninput={(e) => { mixer?.setFilters(strip.id, { eq: { ...strip.filters.eq, [band]: Number((e.currentTarget as HTMLInputElement).value) } }); refreshStrips(); }} /></label>
            {/each}
          </fieldset>
        {/each}

        {#if takes.length}
          <h3>{t('st_recordings')}</h3>
          <ul class="studio-takes">
            {#each takes as take (take.id)}
              <li data-testid="studio-take">
                <span>{take.part === 'voice' ? t('st_take_voice') : take.part === 'clip' ? t('st_take_clip') : t('st_take_program')} · {duration(take.durationMs)}</span>
                <button type="button" class="btn btn-sm" onclick={() => save(take)}>{t('st_save')}</button>
                {#if take.part === 'clip'}<button type="button" class="btn btn-sm" onclick={() => sendClip(take)} data-testid="studio-clip-send">{t('st_clip_send')}</button>{/if}
                {#if canTrim}<button type="button" class="btn btn-sm btn-quiet" onclick={() => startTrim(take)} disabled={trimBusy}>{t('st_trim')}</button>{/if}
                <button type="button" class="btn btn-sm btn-quiet" onclick={() => forget(take)}>{t('st_forget')}</button>
                {#if trimming === take.id}
                  <div class="studio-trim">
                    <label>{t('st_trim_from')} <input type="number" min="0" max={take.durationMs / 1000} step="0.1" bind:value={trimStart} /></label>
                    <label>{t('st_trim_to')} <input type="number" min="0" max={take.durationMs / 1000} step="0.1" bind:value={trimEnd} /></label>
                    <button type="button" class="btn btn-sm btn-primary" onclick={() => void makeTrim(take)} disabled={trimBusy || trimEnd - trimStart < 0.1}>{t('st_trim_make')}</button>
                    <p class="studio-hint">{t('st_trim_hint')}</p>
                  </div>
                {/if}
              </li>
            {/each}
          </ul>
          <p class="studio-hint">{t('st_takes_hint')}</p>
        {/if}
      </section>
    </div>
  </div>
</div>
{/if}

<style>
  .studio-overlay { position: fixed; inset: 0; z-index: var(--z-modal, 1000); display: grid; place-items: center; padding: var(--space-4, 16px); background: color-mix(in srgb, var(--bg-0) 80%, transparent); }
  .studio-overlay[hidden] { display: none; }
  .studio { width: min(1180px, 100%); max-height: calc(min(var(--bridge-visual-viewport-height, 100dvh), 100dvh) - 32px); overflow: auto; background: var(--bg-1); border: 1px solid var(--border); border-radius: var(--radius-modal, 14px); box-shadow: var(--shadow-xl); color: var(--text-primary); }
  .studio-head { display: flex; align-items: center; gap: 10px; padding: 14px 18px; border-bottom: 1px solid var(--border); }
  .studio-head h2 { margin: 0; font: 750 var(--text-lg, 18px)/1.2 var(--font-display, inherit); }
  .studio-close { margin-inline-start: auto; min-width: 40px; min-height: 40px; }
  .studio-badge { padding: 2px 8px; border-radius: 999px; font-size: var(--text-xs, 12px); font-weight: 700; }
  .studio-badge.live { background: var(--danger, #c0392b); color: var(--text-on-solid); }
  .studio-badge.rec { border: 2px solid var(--danger, #c0392b); color: var(--danger, #c0392b); }
  .studio-body { display: grid; grid-template-columns: minmax(0, 3fr) minmax(280px, 2fr); gap: 18px; padding: 18px; }
  .studio-canvas { width: 100%; aspect-ratio: 16 / 9; background: var(--surface-video); border-radius: 10px; display: block; }
  .studio-send { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 12px; }
  .studio-send .btn { min-height: 44px; }
  .studio-consent, .studio-hint { color: var(--text-muted); font-size: var(--text-sm, 14px); line-height: 1.45; }
  .studio-note { min-height: 1.4em; font-size: var(--text-sm, 14px); }
  .studio-side h3 { margin: 16px 0 8px; font-size: var(--text-sm, 14px); color: var(--text-muted); text-transform: uppercase; letter-spacing: .05em; }
  .studio-scenes, .studio-layers, .studio-takes { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
  .studio-scenes li, .studio-layer, .studio-takes li { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 8px; background: var(--bg-2); }
  .studio-scenes li.editing { outline: 2px solid var(--brand-ink); }
  .studio-scene { flex: 1 1 8rem; min-height: 36px; text-align: start; background: none; border: none; color: inherit; font-weight: 600; cursor: pointer; }
  .studio-scene[aria-pressed="true"]::after { content: ' ●'; color: var(--danger, #c0392b); }
  .studio-scene-tools, .studio-layer-tools { display: flex; gap: 4px; margin-inline-start: auto; }
  .studio-text { flex: 1 1 10rem; min-height: 32px; }
  .studio-add, .studio-sources { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
  .studio-sources span { min-width: 7rem; font-weight: 600; }
  .studio-strip { border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; margin: 0 0 8px; display: grid; gap: 6px; }
  .studio-strip legend { font-weight: 700; padding: 0 4px; }
  .studio-meter { height: 8px; border-radius: 4px; background: var(--bg-2); overflow: hidden; }
  .studio-meter i { display: block; height: 100%; background: var(--success, #2e8b57); transition: width 100ms linear; }
  .studio-check { display: inline-flex; align-items: center; gap: 6px; }
  .studio-trim { flex-basis: 100%; display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .studio-trim input { width: 6rem; }
  @media (max-width: 860px) { .studio-body { grid-template-columns: 1fr; } }
  @media (prefers-reduced-motion: reduce) { .studio-meter i { transition: none; } }
</style>
