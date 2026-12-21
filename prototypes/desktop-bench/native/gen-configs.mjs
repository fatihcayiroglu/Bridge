// Benchmark configurations for a native Linux desktop, from what setup detected on this machine.
// usage: node gen-configs.mjs <detect.json> <phase> <wayland|x11>  > configs.json
// Phases: list, chat, cold, long, power, uncapped. Names are <app>-<gpu>[-<variant>]; the session type is
// recorded in the result directory, not the name, so Wayland and X11 runs compare by name.
import fs from 'node:fs';

const [detectFile, phase, session] = process.argv.slice(2);
const d = JSON.parse(fs.readFileSync(detectFile, 'utf8'));
const display = session === 'x11' ? 'x11' : 'wayland';

// How each GPU is selected, per graphics API. Every value is an ordinary driver/loader variable; nothing here
// changes the system.
const gpus = {};
if (d.amd) {
  gpus.amd = {
    gl: { DRI_PRIME: '0' },
    vk: { ZED_DEVICE_ID: d.amd.device, MESA_VK_DEVICE_SELECT: `${d.amd.vendor}:${d.amd.device}` },
    wgpu: { WGPU_BACKEND: 'vulkan', WGPU_ADAPTER_NAME: 'AMD' },
  };
}
if (d.nv && d.nv.usable) {
  const proprietary = d.nv.driver === 'nvidia';
  gpus.nv = {
    gl: proprietary
      ? { __NV_PRIME_RENDER_OFFLOAD: '1', __GLX_VENDOR_LIBRARY_NAME: 'nvidia', __EGL_VENDOR_LIBRARY_FILENAMES: '/usr/share/glvnd/egl_vendor.d/10_nvidia.json', __VK_LAYER_NV_optimus: 'NVIDIA_only' }
      : { DRI_PRIME: '1' },
    vk: proprietary
      ? { ZED_DEVICE_ID: d.nv.device, __NV_PRIME_RENDER_OFFLOAD: '1', __VK_LAYER_NV_optimus: 'NVIDIA_only' }
      : { ZED_DEVICE_ID: d.nv.device, MESA_VK_DEVICE_SELECT: `${d.nv.vendor}:${d.nv.device}` },
    wgpu: { WGPU_BACKEND: 'vulkan', WGPU_ADAPTER_NAME: 'NVIDIA', ...(proprietary ? { __NV_PRIME_RENDER_OFFLOAD: '1' } : {}) },
  };
}
const lavapipe = { VK_ICD_FILENAMES: d.lavapipeIcd || '/usr/share/vulkan/icd.d/lvp_icd.json' };

// Iced is forced onto wgpu so that a missing GPU adapter fails the run instead of silently drawing on the CPU
// (what happened under WSL).
const toolkit = {
  electron: (g) => ({ app: 'electron', env: { ...g.gl } }),
  tauri: (g) => ({ app: 'tauri', env: { ...g.gl } }),
  slint: (g) => ({ app: 'slint', env: { ...g.gl, SLINT_BACKEND: 'winit-femtovg' } }),
  iced: (g) => ({ app: 'iced', env: { ...g.wgpu, ICED_BACKEND: 'wgpu' } }),
  gpui: (g) => ({ app: 'gpui', env: { ...g.vk } }),
};
const chatApp = { electron: 'electron', tauri: 'tauri', gpui: 'gpui-chat' };

const out = [];
const add = (name, c, extra = {}) => out.push({ name, display, ...c, ...extra, env: { ...(c.env || {}), ...(extra.env || {}) } });
const gpuNames = Object.keys(gpus);

if (phase === 'list' || phase === 'cold') {
  for (const g of phase === 'cold' ? gpuNames.slice(0, 1) : gpuNames) {
    for (const [t, make] of Object.entries(toolkit)) add(`${t}-${g}`, make(gpus[g]));
  }
  add('electron-sw', { app: 'electron', args: ['--disable-gpu'] });
  add('gpui-sw', { app: 'gpui', env: lavapipe });
}
if (phase === 'refresh') {
  // Refresh-rate sweep: the two candidates under evaluation on each GPU.
  for (const g of gpuNames) for (const t of ['electron', 'gpui']) add(`${t}-${g}`, toolkit[t](gpus[g]));
}
if (phase === 'uncapped') {
  // Uncapped rendering exists only where the toolkit offers it: Chromium's switches. GPUI (Blade, FIFO
  // presentation), Slint and Iced have no switch for it in these versions; that is recorded, not emulated.
  for (const g of gpuNames) add(`electron-${g}-uncapped`, toolkit.electron(gpus[g]), { args: ['--disable-frame-rate-limit', '--disable-gpu-vsync'] });
}
if (phase === 'chat' || phase === 'power') {
  for (const g of gpuNames) {
    for (const t of phase === 'power' ? ['electron', 'gpui'] : ['electron', 'tauri', 'gpui']) {
      const base = toolkit[t](gpus[g]);
      add(`chat-${t}-${g}`, { ...base, app: chatApp[t] }, { env: { BENCH_MODE: 'chat' } });
    }
  }
  add('chat-electron-sw', { app: 'electron', args: ['--disable-gpu'] }, { env: { BENCH_MODE: 'chat' } });
  add('chat-gpui-sw', { app: 'gpui-chat', env: lavapipe }, { env: { BENCH_MODE: 'chat' } });
}
if (phase === 'long') {
  for (const g of gpuNames) {
    add(`long-electron-${g}`, toolkit.electron(gpus[g]), { env: { BENCH_MODE: 'chat' } });
    add(`long-gpui-${g}`, { ...toolkit.gpui(gpus[g]), app: 'gpui-chat' }, { env: { BENCH_MODE: 'chat' } });
  }
  if (!gpuNames.length) { // no usable GPU detected: the software pair, so the phase still says something
    add('long-electron-sw', { app: 'electron', args: ['--disable-gpu'] }, { env: { BENCH_MODE: 'chat' } });
    add('long-gpui-sw', { app: 'gpui-chat', env: lavapipe }, { env: { BENCH_MODE: 'chat' } });
  }
}
if (!out.length) throw new Error(`no configurations for phase ${phase}`);
process.stdout.write(JSON.stringify(out, null, 1) + '\n');
