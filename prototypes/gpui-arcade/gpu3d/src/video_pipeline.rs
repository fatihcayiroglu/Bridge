//! GPU-accelerated video color-space conversion (I420/NV12 → RGBA8), shared GPU texture pooling,
//! and HDR10 (10-bit ST.2084 PQ / BT.2020) → SDR (BT.709 / sRGB) tone-mapping on `wgpu`.
//!
//! Covers requirements:
//! - D13-05-07: Efficient GPU texture sharing (`SharedTexturePool`, `SharedTextureHandle`)
//! - D13-05-10: GPU color-space conversion (`GpuVideoConverter`, WGSL I420/NV12 shaders, BT.601/709/2020)
//! - D17-02-04: HDR10, 10-bit color & SDR tone-mapping (`HdrCapabilities`, ST.2084 PQ, BT.2020→BT.709, ACES)

use std::collections::VecDeque;
use std::sync::{Arc, mpsc};

use crate::{Error, block_on};

/// Color matrix and range for YUV → RGB conversion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ColorMatrix {
    Bt601Limited,
    Bt601Full,
    Bt709Limited,
    Bt709Full,
    Bt2020Limited,
    Bt2020Full,
}

impl ColorMatrix {
    /// Returns `(y_offset, y_scale, cb_to_g, cr_to_r, cr_to_g, cb_to_b)` for `R, G, B` in `[0, 1]`.
    pub const fn params(self) -> [f32; 6] {
        // Kr, Kb for each standard:
        // BT.601:  Kr = 0.299,  Kb = 0.114
        // BT.709:  Kr = 0.2126, Kb = 0.0722
        // BT.2020: Kr = 0.2627, Kb = 0.0593
        match self {
            Self::Bt601Limited => [
                16.0 / 255.0,
                255.0 / 219.0,
                -0.391762,
                1.596027,
                -0.812968,
                2.017232,
            ],
            Self::Bt601Full => [0.0, 1.0, -0.344136, 1.402, -0.714136, 1.772],
            Self::Bt709Limited => [
                16.0 / 255.0,
                255.0 / 219.0,
                -0.213249,
                1.792741,
                -0.532909,
                2.112402,
            ],
            Self::Bt709Full => [0.0, 1.0, -0.187324, 1.5748, -0.468124, 1.8556],
            Self::Bt2020Limited => [
                16.0 / 255.0,
                255.0 / 219.0,
                -0.187082,
                1.678674,
                -0.650424,
                2.141772,
            ],
            Self::Bt2020Full => [0.0, 1.0, -0.164553, 1.4746, -0.571353, 1.8814],
        }
    }

    pub const fn is_limited(self) -> bool {
        matches!(
            self,
            Self::Bt601Limited | Self::Bt709Limited | Self::Bt2020Limited
        )
    }
}

/// Hardware HDR / 10-bit format capabilities reported by the active `wgpu::Adapter`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HdrCapabilities {
    pub rgb10a2_renderable: bool,
    pub rgb10a2_sampleable: bool,
    pub rgba16f_renderable: bool,
    pub rgba16f_sampleable: bool,
}

impl HdrCapabilities {
    pub fn probe(adapter: &wgpu::Adapter) -> Self {
        let f10 = adapter.get_texture_format_features(wgpu::TextureFormat::Rgb10a2Unorm);
        let f16 = adapter.get_texture_format_features(wgpu::TextureFormat::Rgba16Float);
        Self {
            rgb10a2_renderable: f10
                .allowed_usages
                .contains(wgpu::TextureUsages::RENDER_ATTACHMENT),
            rgb10a2_sampleable: f10
                .allowed_usages
                .contains(wgpu::TextureUsages::TEXTURE_BINDING),
            rgba16f_renderable: f16
                .allowed_usages
                .contains(wgpu::TextureUsages::RENDER_ATTACHMENT),
            rgba16f_sampleable: f16
                .allowed_usages
                .contains(wgpu::TextureUsages::TEXTURE_BINDING),
        }
    }

    /// Whether the adapter can process 10-bit HDR10 input textures on the GPU.
    pub const fn supports_hdr10_pipeline(self) -> bool {
        self.rgb10a2_sampleable
    }
}

/// SMPTE ST.2084 PQ EOTF: maps normalized 10-bit PQ code value `v` in `[0, 1]` to linear luminance in cd/m² `[0, 10000]`.
pub fn pq_eotf(v: f32) -> f32 {
    const M1: f32 = 2610.0 / 16384.0;
    const M2: f32 = 2523.0 / 4096.0 * 128.0;
    const C1: f32 = 3424.0 / 4096.0;
    const C2: f32 = 2413.0 / 4096.0 * 32.0;
    const C3: f32 = 2392.0 / 4096.0 * 32.0;
    let clamped = v.clamp(0.0, 1.0);
    if clamped <= 0.0 {
        return 0.0;
    }
    let vp = clamped.powf(1.0 / M2);
    let num = (vp - C1).max(0.0);
    let den = (C2 - C3 * vp).max(1e-6);
    (num / den).powf(1.0 / M1) * 10_000.0
}

/// Inverse SMPTE ST.2084 PQ OETF: maps linear luminance in cd/m² `[0, 10000]` to normalized PQ `[0, 1]`.
pub fn pq_oetf(nits: f32) -> f32 {
    const M1: f32 = 2610.0 / 16384.0;
    const M2: f32 = 2523.0 / 4096.0 * 128.0;
    const C1: f32 = 3424.0 / 4096.0;
    const C2: f32 = 2413.0 / 4096.0 * 32.0;
    const C3: f32 = 2392.0 / 4096.0 * 32.0;
    let l = (nits / 10_000.0).clamp(0.0, 1.0);
    if l <= 0.0 {
        return 0.0;
    }
    let lm1 = l.powf(M1);
    ((C1 + C2 * lm1) / (1.0 + C3 * lm1)).powf(M2)
}

/// Converts linear ITU-R BT.2020 RGB to linear ITU-R BT.709 RGB (D65 white point preserved).
pub fn bt2020_to_bt709(rgb: [f32; 3]) -> [f32; 3] {
    let r = 1.660_491 * rgb[0] - 0.587_641 * rgb[1] - 0.072_850 * rgb[2];
    let g = -0.124_550 * rgb[0] + 1.132_900 * rgb[1] - 0.008_349 * rgb[2];
    let b = -0.018_151 * rgb[0] - 0.100_579 * rgb[1] + 1.118_730 * rgb[2];
    [r.max(0.0), g.max(0.0), b.max(0.0)]
}

/// ACES filmic tone-mapping operator for SDR display targets.
pub fn aces_tonemap(rgb: [f32; 3]) -> [f32; 3] {
    let map = |x: f32| -> f32 {
        let x = x.max(0.0);
        ((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14)).clamp(0.0, 1.0)
    };
    [map(rgb[0]), map(rgb[1]), map(rgb[2])]
}

/// Standard sRGB OETF: linear `[0, 1]` → display-referred sRGB `[0, 1]`.
pub fn linear_to_srgb(v: f32) -> f32 {
    let c = v.clamp(0.0, 1.0);
    if c <= 0.003_130_8 {
        12.92 * c
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

/// Packs 10-bit normalized `(r, g, b)` and 2-bit `a` into `Rgb10a2Unorm` (`u32`, little-endian).
pub fn pack_rgb10a2(r: f32, g: f32, b: f32, a: f32) -> u32 {
    let r10 = (r.clamp(0.0, 1.0) * 1023.0).round() as u32;
    let g10 = (g.clamp(0.0, 1.0) * 1023.0).round() as u32;
    let b10 = (b.clamp(0.0, 1.0) * 1023.0).round() as u32;
    let a2 = (a.clamp(0.0, 1.0) * 3.0).round() as u32;
    r10 | (g10 << 10) | (b10 << 20) | (a2 << 30)
}

/// CPU reference I420 → RGBA8 conversion for any `ColorMatrix`.
pub fn i420_to_rgba_cpu(
    y_plane: &[u8],
    u_plane: &[u8],
    v_plane: &[u8],
    width: u32,
    height: u32,
    matrix: ColorMatrix,
) -> Vec<u8> {
    let (w, h) = (width as usize, height as usize);
    let cw = w / 2;
    let p = matrix.params();
    let mut out = vec![0u8; w * h * 4];
    for row in 0..h {
        let cr = row / 2;
        for col in 0..w {
            let y = f32::from(y_plane[row * w + col]) / 255.0;
            let u = f32::from(u_plane[cr * cw + col / 2]) / 255.0 - 0.5;
            let v = f32::from(v_plane[cr * cw + col / 2]) / 255.0 - 0.5;
            let y_lin = (y - p[0]) * p[1];
            let r = (y_lin + p[3] * v).clamp(0.0, 1.0);
            let g = (y_lin + p[2] * u + p[4] * v).clamp(0.0, 1.0);
            let b = (y_lin + p[5] * u).clamp(0.0, 1.0);
            let idx = (row * w + col) * 4;
            out[idx] = (r * 255.0).round() as u8;
            out[idx + 1] = (g * 255.0).round() as u8;
            out[idx + 2] = (b * 255.0).round() as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// CPU reference NV12 (Y plane + interleaved UV plane) → RGBA8 conversion.
pub fn nv12_to_rgba_cpu(
    y_plane: &[u8],
    uv_plane: &[u8],
    width: u32,
    height: u32,
    matrix: ColorMatrix,
) -> Vec<u8> {
    let (w, h) = (width as usize, height as usize);
    let p = matrix.params();
    let mut out = vec![0u8; w * h * 4];
    for row in 0..h {
        let cr = row / 2;
        for col in 0..w {
            let y = f32::from(y_plane[row * w + col]) / 255.0;
            let uv_idx = cr * w + (col & !1);
            let u = f32::from(uv_plane[uv_idx]) / 255.0 - 0.5;
            let v = f32::from(uv_plane[uv_idx + 1]) / 255.0 - 0.5;
            let y_lin = (y - p[0]) * p[1];
            let r = (y_lin + p[3] * v).clamp(0.0, 1.0);
            let g = (y_lin + p[2] * u + p[4] * v).clamp(0.0, 1.0);
            let b = (y_lin + p[5] * u).clamp(0.0, 1.0);
            let idx = (row * w + col) * 4;
            out[idx] = (r * 255.0).round() as u8;
            out[idx + 1] = (g * 255.0).round() as u8;
            out[idx + 2] = (b * 255.0).round() as u8;
            out[idx + 3] = 255;
        }
    }
    out
}

/// CPU reference HDR10 (`Rgb10a2Unorm` PQ BT.2020) → SDR RGBA8 (BT.709 sRGB) tone-mapping.
pub fn hdr10_to_sdr_rgba8_cpu(
    rgb10a2: &[u32],
    width: u32,
    height: u32,
    peak_sdr_nits: f32,
) -> Vec<u8> {
    let peak = peak_sdr_nits.max(80.0);
    let count = (width as usize) * (height as usize);
    let mut out = vec![0u8; count * 4];
    for (i, &word) in rgb10a2.iter().take(count).enumerate() {
        let r_pq = (word & 0x3ff) as f32 / 1023.0;
        let g_pq = ((word >> 10) & 0x3ff) as f32 / 1023.0;
        let b_pq = ((word >> 20) & 0x3ff) as f32 / 1023.0;
        let a = ((word >> 30) & 0x3) as f32 / 3.0;
        let nits = [pq_eotf(r_pq), pq_eotf(g_pq), pq_eotf(b_pq)];
        let bt709 = bt2020_to_bt709([nits[0] / peak, nits[1] / peak, nits[2] / peak]);
        let mapped = aces_tonemap(bt709);
        let idx = i * 4;
        out[idx] = (linear_to_srgb(mapped[0]) * 255.0).round() as u8;
        out[idx + 1] = (linear_to_srgb(mapped[1]) * 255.0).round() as u8;
        out[idx + 2] = (linear_to_srgb(mapped[2]) * 255.0).round() as u8;
        out[idx + 3] = (a * 255.0).round() as u8;
    }
    out
}

/// A reference-counted GPU texture handle that can be shared across multiple render passes
/// (call tile, Picture-in-Picture, Studio preview) without CPU readback or duplicate uploads.
#[derive(Debug, Clone)]
pub struct SharedTextureHandle {
    texture: Arc<wgpu::Texture>,
    view: Arc<wgpu::TextureView>,
    pub width: u32,
    pub height: u32,
    pub format: wgpu::TextureFormat,
}

impl SharedTextureHandle {
    pub fn texture(&self) -> &wgpu::Texture {
        &self.texture
    }

    pub fn view(&self) -> &wgpu::TextureView {
        &self.view
    }

    /// Number of active owners sharing this GPU texture.
    pub fn share_count(&self) -> usize {
        Arc::strong_count(&self.texture)
    }

    pub fn byte_size(&self) -> u64 {
        let bpp: u64 = match self.format {
            wgpu::TextureFormat::R8Unorm => 1,
            wgpu::TextureFormat::Rg8Unorm => 2,
            wgpu::TextureFormat::Rgba8Unorm
            | wgpu::TextureFormat::Bgra8Unorm
            | wgpu::TextureFormat::Rgb10a2Unorm => 4,
            wgpu::TextureFormat::Rgba16Float => 8,
            _ => 4,
        };
        u64::from(self.width) * u64::from(self.height) * bpp
    }
}

/// Telemetry for `SharedTexturePool`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TexturePoolStats {
    pub hits: u64,
    pub misses: u64,
    pub pooled_count: usize,
    pub pooled_bytes: u64,
}

/// Bounded LRU pool of GPU textures eliminating per-frame allocation churn for video frames.
#[derive(Debug)]
pub struct SharedTexturePool {
    max_textures: usize,
    max_bytes: u64,
    entries: VecDeque<SharedTextureHandle>,
    pooled_bytes: u64,
    hits: u64,
    misses: u64,
}

impl SharedTexturePool {
    pub const fn new(max_textures: usize, max_bytes: u64) -> Self {
        Self {
            max_textures,
            max_bytes,
            entries: VecDeque::new(),
            pooled_bytes: 0,
            hits: 0,
            misses: 0,
        }
    }

    pub fn acquire(
        &mut self,
        device: &wgpu::Device,
        width: u32,
        height: u32,
        format: wgpu::TextureFormat,
        usage: wgpu::TextureUsages,
    ) -> SharedTextureHandle {
        if let Some(pos) = self
            .entries
            .iter()
            .position(|e| e.width == width && e.height == height && e.format == format)
            && let Some(entry) = self.entries.remove(pos)
        {
            self.pooled_bytes = self.pooled_bytes.saturating_sub(entry.byte_size());
            self.hits += 1;
            return entry;
        }
        self.misses += 1;
        let texture = Arc::new(device.create_texture(&wgpu::TextureDescriptor {
            label: Some("bridge-shared-video-tex"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
        }));
        let view = Arc::new(texture.create_view(&wgpu::TextureViewDescriptor::default()));
        SharedTextureHandle {
            texture,
            view,
            width,
            height,
            format,
        }
    }

    /// Returns a texture to the pool if no other consumer holds a clone and it fits the budget.
    pub fn release(&mut self, handle: SharedTextureHandle) {
        if handle.share_count() > 1 {
            return;
        }
        let bytes = handle.byte_size();
        if self.max_textures == 0 || bytes > self.max_bytes {
            return;
        }
        while self.entries.len() >= self.max_textures || self.pooled_bytes + bytes > self.max_bytes
        {
            let Some(evicted) = self.entries.pop_front() else {
                break;
            };
            self.pooled_bytes = self.pooled_bytes.saturating_sub(evicted.byte_size());
        }
        self.pooled_bytes += bytes;
        self.entries.push_back(handle);
    }

    pub fn stats(&self) -> TexturePoolStats {
        TexturePoolStats {
            hits: self.hits,
            misses: self.misses,
            pooled_count: self.entries.len(),
            pooled_bytes: self.pooled_bytes,
        }
    }
}

const I420_SHADER: &str = r"
struct Params {
    p0: vec4<f32>, // y_offset, y_scale, cb_to_g, cr_to_r
    p1: vec4<f32>, // cr_to_g, cb_to_b, 0, 0
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var y_tex: texture_2d<f32>;
@group(0) @binding(2) var u_tex: texture_2d<f32>;
@group(0) @binding(3) var v_tex: texture_2d<f32>;
@group(0) @binding(4) var samp: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) idx: u32) -> VsOut {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -3.0),
        vec2<f32>(-1.0,  1.0),
        vec2<f32>( 3.0,  1.0),
    );
    let p = pos[idx];
    var o: VsOut;
    o.pos = vec4<f32>(p, 0.0, 1.0);
    o.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
    return o;
}

@fragment
fn fs(i: VsOut) -> @location(0) vec4<f32> {
    let y = textureSample(y_tex, samp, i.uv).r;
    let u = textureSample(u_tex, samp, i.uv).r - 0.5;
    let v = textureSample(v_tex, samp, i.uv).r - 0.5;
    let y_lin = (y - params.p0.x) * params.p0.y;
    let r = clamp(y_lin + params.p0.w * v, 0.0, 1.0);
    let g = clamp(y_lin + params.p0.z * u + params.p1.x * v, 0.0, 1.0);
    let b = clamp(y_lin + params.p1.y * u, 0.0, 1.0);
    return vec4<f32>(r, g, b, 1.0);
}
";

const NV12_SHADER: &str = r"
struct Params {
    p0: vec4<f32>,
    p1: vec4<f32>,
};
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var y_tex: texture_2d<f32>;
@group(0) @binding(2) var uv_tex: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) idx: u32) -> VsOut {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -3.0),
        vec2<f32>(-1.0,  1.0),
        vec2<f32>( 3.0,  1.0),
    );
    let p = pos[idx];
    var o: VsOut;
    o.pos = vec4<f32>(p, 0.0, 1.0);
    o.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
    return o;
}

@fragment
fn fs(i: VsOut) -> @location(0) vec4<f32> {
    let y = textureSample(y_tex, samp, i.uv).r;
    let c = textureSample(uv_tex, samp, i.uv).rg - vec2<f32>(0.5, 0.5);
    let y_lin = (y - params.p0.x) * params.p0.y;
    let r = clamp(y_lin + params.p0.w * c.y, 0.0, 1.0);
    let g = clamp(y_lin + params.p0.z * c.x + params.p1.x * c.y, 0.0, 1.0);
    let b = clamp(y_lin + params.p1.y * c.x, 0.0, 1.0);
    return vec4<f32>(r, g, b, 1.0);
}
";

const HDR10_TONEMAP_SHADER: &str = r"
struct HdrParams {
    peak_sdr_nits: f32,
    _pad0: f32,
    _pad1: f32,
    _pad2: f32,
};
@group(0) @binding(0) var<uniform> hdr: HdrParams;
@group(0) @binding(1) var hdr_tex: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) uv: vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) idx: u32) -> VsOut {
    var pos = array<vec2<f32>, 3>(
        vec2<f32>(-1.0, -3.0),
        vec2<f32>(-1.0,  1.0),
        vec2<f32>( 3.0,  1.0),
    );
    let p = pos[idx];
    var o: VsOut;
    o.pos = vec4<f32>(p, 0.0, 1.0);
    o.uv = vec2<f32>(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5);
    return o;
}

fn pq_eotf(v: f32) -> f32 {
    let m1 = 2610.0 / 16384.0;
    let m2 = 2523.0 / 4096.0 * 128.0;
    let c1 = 3424.0 / 4096.0;
    let c2 = 2413.0 / 4096.0 * 32.0;
    let c3 = 2392.0 / 4096.0 * 32.0;
    let cl = clamp(v, 0.0, 1.0);
    if cl <= 0.0 { return 0.0; }
    let vp = pow(cl, 1.0 / m2);
    let num = max(vp - c1, 0.0);
    let den = max(c2 - c3 * vp, 0.000001);
    return pow(num / den, 1.0 / m1) * 10000.0;
}

fn aces(x: f32) -> f32 {
    let v = max(x, 0.0);
    return clamp((v * (2.51 * v + 0.03)) / (v * (2.43 * v + 0.59) + 0.14), 0.0, 1.0);
}

fn to_srgb(v: f32) -> f32 {
    let c = clamp(v, 0.0, 1.0);
    if c <= 0.0031308 { return 12.92 * c; }
    return 1.055 * pow(c, 1.0 / 2.4) - 0.055;
}

@fragment
fn fs(i: VsOut) -> @location(0) vec4<f32> {
    let src = textureSample(hdr_tex, samp, i.uv);
    let peak = max(hdr.peak_sdr_nits, 80.0);
    let r_n = pq_eotf(src.r) / peak;
    let g_n = pq_eotf(src.g) / peak;
    let b_n = pq_eotf(src.b) / peak;
    let r7 = max(1.660491 * r_n - 0.587641 * g_n - 0.072850 * b_n, 0.0);
    let g7 = max(-0.124550 * r_n + 1.132900 * g_n - 0.008349 * b_n, 0.0);
    let b7 = max(-0.018151 * r_n - 0.100579 * g_n + 1.118730 * b_n, 0.0);
    return vec4<f32>(to_srgb(aces(r7)), to_srgb(aces(g7)), to_srgb(aces(b7)), src.a);
}
";

/// GPU-accelerated YUV → RGBA8 and HDR10 → SDR converter with pooled shared output textures.
pub struct GpuVideoConverter {
    device: wgpu::Device,
    queue: wgpu::Queue,
    sampler: wgpu::Sampler,
    i420_pipeline: wgpu::RenderPipeline,
    i420_layout: wgpu::BindGroupLayout,
    nv12_pipeline: wgpu::RenderPipeline,
    nv12_layout: wgpu::BindGroupLayout,
    hdr10_pipeline: wgpu::RenderPipeline,
    hdr10_layout: wgpu::BindGroupLayout,
    params_buf: wgpu::Buffer,
    hdr_buf: wgpu::Buffer,
    pub pool: SharedTexturePool,
    pub hdr_capabilities: HdrCapabilities,
}

impl std::fmt::Debug for GpuVideoConverter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GpuVideoConverter")
            .field("hdr_capabilities", &self.hdr_capabilities)
            .field("pool", &self.pool.stats())
            .finish_non_exhaustive()
    }
}

impl GpuVideoConverter {
    /// Initializes the GPU video pipeline on the best available adapter (or software fallback).
    pub fn new(allow_software_fallback: bool) -> Result<Self, Error> {
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            ..Default::default()
        }))
        .or_else(|e| {
            if !allow_software_fallback {
                return Err(e);
            }
            block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::LowPower,
                force_fallback_adapter: true,
                compatible_surface: None,
                ..Default::default()
            }))
        })
        .map_err(|e| Error::NoAdapter(e.to_string()))?;

        let hdr_capabilities = HdrCapabilities::probe(&adapter);
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("bridge-gpu-video"),
            ..Default::default()
        }))
        .map_err(|e| Error::Device(e.to_string()))?;

        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("video-nearest"),
            mag_filter: wgpu::FilterMode::Nearest,
            min_filter: wgpu::FilterMode::Nearest,
            ..Default::default()
        });

        let params_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("yuv-params"),
            size: 32,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let hdr_buf = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("hdr-params"),
            size: 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });

        let (i420_layout, i420_pipeline) = build_pipeline(
            &device,
            "i420",
            I420_SHADER,
            &[
                uniform_entry(0),
                tex_entry(1),
                tex_entry(2),
                tex_entry(3),
                sampler_entry(4),
            ],
        );
        let (nv12_layout, nv12_pipeline) = build_pipeline(
            &device,
            "nv12",
            NV12_SHADER,
            &[
                uniform_entry(0),
                tex_entry(1),
                tex_entry(2),
                sampler_entry(3),
            ],
        );
        let (hdr10_layout, hdr10_pipeline) = build_pipeline(
            &device,
            "hdr10",
            HDR10_TONEMAP_SHADER,
            &[uniform_entry(0), tex_entry(1), sampler_entry(2)],
        );

        Ok(Self {
            device,
            queue,
            sampler,
            i420_pipeline,
            i420_layout,
            nv12_pipeline,
            nv12_layout,
            hdr10_pipeline,
            hdr10_layout,
            params_buf,
            hdr_buf,
            pool: SharedTexturePool::new(16, 128 * 1024 * 1024),
            hdr_capabilities,
        })
    }

    pub fn convert_i420(
        &mut self,
        y_plane: &[u8],
        u_plane: &[u8],
        v_plane: &[u8],
        width: u32,
        height: u32,
        matrix: ColorMatrix,
    ) -> SharedTextureHandle {
        let p = matrix.params();
        let uniform: [f32; 8] = [p[0], p[1], p[2], p[3], p[4], p[5], 0.0, 0.0];
        write_floats(&self.queue, &self.params_buf, &uniform);

        let y_tex = upload_plane(
            &self.device,
            &self.queue,
            y_plane,
            width,
            height,
            wgpu::TextureFormat::R8Unorm,
            1,
        );
        let u_tex = upload_plane(
            &self.device,
            &self.queue,
            u_plane,
            width / 2,
            height / 2,
            wgpu::TextureFormat::R8Unorm,
            1,
        );
        let v_tex = upload_plane(
            &self.device,
            &self.queue,
            v_plane,
            width / 2,
            height / 2,
            wgpu::TextureFormat::R8Unorm,
            1,
        );
        let y_view = y_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let u_view = u_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let v_view = v_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let out = self.pool.acquire(
            &self.device,
            width,
            height,
            wgpu::TextureFormat::Rgba8Unorm,
            wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC,
        );
        let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("i420-bg"),
            layout: &self.i420_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.params_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&y_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&u_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::TextureView(&v_view),
                },
                wgpu::BindGroupEntry {
                    binding: 4,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
            ],
        });
        run_fullscreen_pass(
            &self.device,
            &self.queue,
            &self.i420_pipeline,
            &bg,
            out.view(),
        );
        out
    }

    pub fn convert_nv12(
        &mut self,
        y_plane: &[u8],
        uv_plane: &[u8],
        width: u32,
        height: u32,
        matrix: ColorMatrix,
    ) -> SharedTextureHandle {
        let p = matrix.params();
        let uniform: [f32; 8] = [p[0], p[1], p[2], p[3], p[4], p[5], 0.0, 0.0];
        write_floats(&self.queue, &self.params_buf, &uniform);

        let y_tex = upload_plane(
            &self.device,
            &self.queue,
            y_plane,
            width,
            height,
            wgpu::TextureFormat::R8Unorm,
            1,
        );
        let uv_tex = upload_plane(
            &self.device,
            &self.queue,
            uv_plane,
            width / 2,
            height / 2,
            wgpu::TextureFormat::Rg8Unorm,
            2,
        );
        let y_view = y_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let uv_view = uv_tex.create_view(&wgpu::TextureViewDescriptor::default());

        let out = self.pool.acquire(
            &self.device,
            width,
            height,
            wgpu::TextureFormat::Rgba8Unorm,
            wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC,
        );
        let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("nv12-bg"),
            layout: &self.nv12_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.params_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&y_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::TextureView(&uv_view),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
            ],
        });
        run_fullscreen_pass(
            &self.device,
            &self.queue,
            &self.nv12_pipeline,
            &bg,
            out.view(),
        );
        out
    }

    pub fn tonemap_hdr10(
        &mut self,
        rgb10a2: &[u32],
        width: u32,
        height: u32,
        peak_sdr_nits: f32,
    ) -> SharedTextureHandle {
        let uniform: [f32; 4] = [peak_sdr_nits.max(80.0), 0.0, 0.0, 0.0];
        write_floats(&self.queue, &self.hdr_buf, &uniform);

        let mut bytes = Vec::with_capacity(rgb10a2.len() * 4);
        for &word in rgb10a2 {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        let hdr_tex = upload_plane(
            &self.device,
            &self.queue,
            &bytes,
            width,
            height,
            wgpu::TextureFormat::Rgb10a2Unorm,
            4,
        );
        let hdr_view = hdr_tex.create_view(&wgpu::TextureViewDescriptor::default());
        let out = self.pool.acquire(
            &self.device,
            width,
            height,
            wgpu::TextureFormat::Rgba8Unorm,
            wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::COPY_SRC,
        );
        let bg = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("hdr10-bg"),
            layout: &self.hdr10_layout,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: self.hdr_buf.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&hdr_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: wgpu::BindingResource::Sampler(&self.sampler),
                },
            ],
        });
        run_fullscreen_pass(
            &self.device,
            &self.queue,
            &self.hdr10_pipeline,
            &bg,
            out.view(),
        );
        out
    }

    pub fn readback_rgba8(&self, handle: &SharedTextureHandle) -> Result<Vec<u8>, Error> {
        let row_bytes = handle.width * 4;
        let padded_row = row_bytes.next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
        let buf = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("video-readback"),
            size: u64::from(padded_row) * u64::from(handle.height),
            usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let mut enc = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
        enc.copy_texture_to_buffer(
            handle.texture().as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &buf,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_row),
                    rows_per_image: Some(handle.height),
                },
            },
            wgpu::Extent3d {
                width: handle.width,
                height: handle.height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit([enc.finish()]);
        let slice = buf.slice(..);
        let (tx, rx) = mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |res| {
            let _ = tx.send(res);
        });
        let _ = self.device.poll(wgpu::PollType::wait_indefinitely());
        rx.recv()
            .map_err(|e| Error::Readback(e.to_string()))?
            .map_err(|e| Error::Readback(e.to_string()))?;

        let mapped = slice
            .get_mapped_range()
            .map_err(|e| Error::Readback(e.to_string()))?;
        let mut out = Vec::with_capacity((row_bytes * handle.height) as usize);
        for row in 0..handle.height as usize {
            let start = row * padded_row as usize;
            out.extend_from_slice(&mapped[start..start + row_bytes as usize]);
        }
        drop(mapped);
        buf.unmap();
        Ok(out)
    }
}

fn uniform_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

fn tex_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: false },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn sampler_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::NonFiltering),
        count: None,
    }
}

fn build_pipeline(
    device: &wgpu::Device,
    label: &str,
    src: &str,
    entries: &[wgpu::BindGroupLayoutEntry],
) -> (wgpu::BindGroupLayout, wgpu::RenderPipeline) {
    let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some(label),
        source: wgpu::ShaderSource::Wgsl(src.into()),
    });
    let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some(label),
        entries,
    });
    let pipe_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some(label),
        bind_group_layouts: &[Some(&layout)],
        immediate_size: 0,
    });
    let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some(label),
        layout: Some(&pipe_layout),
        vertex: wgpu::VertexState {
            module: &shader,
            entry_point: Some("vs"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            buffers: &[],
        },
        fragment: Some(wgpu::FragmentState {
            module: &shader,
            entry_point: Some("fs"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format: wgpu::TextureFormat::Rgba8Unorm,
                blend: None,
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        multiview_mask: None,
        cache: None,
    });
    (layout, pipeline)
}

fn write_floats(queue: &wgpu::Queue, buf: &wgpu::Buffer, floats: &[f32]) {
    let mut bytes = Vec::with_capacity(floats.len() * 4);
    for &f in floats {
        bytes.extend_from_slice(&f.to_le_bytes());
    }
    queue.write_buffer(buf, 0, &bytes);
}

fn upload_plane(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    data: &[u8],
    width: u32,
    height: u32,
    format: wgpu::TextureFormat,
    bpp: u32,
) -> wgpu::Texture {
    let tex = device.create_texture(&wgpu::TextureDescriptor {
        label: Some("video-plane"),
        size: wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
        mip_level_count: 1,
        sample_count: 1,
        dimension: wgpu::TextureDimension::D2,
        format,
        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
        view_formats: &[],
    });
    queue.write_texture(
        tex.as_image_copy(),
        data,
        wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(width * bpp),
            rows_per_image: Some(height),
        },
        wgpu::Extent3d {
            width,
            height,
            depth_or_array_layers: 1,
        },
    );
    tex
}

fn run_fullscreen_pass(
    device: &wgpu::Device,
    queue: &wgpu::Queue,
    pipeline: &wgpu::RenderPipeline,
    bind_group: &wgpu::BindGroup,
    target: &wgpu::TextureView,
) {
    let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor::default());
    {
        let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
            label: Some("video-pass"),
            color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                view: target,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                    store: wgpu::StoreOp::Store,
                },
            })],
            depth_stencil_attachment: None,
            timestamp_writes: None,
            occlusion_query_set: None,
            multiview_mask: None,
        });
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, bind_group, &[]);
        pass.draw(0..3, 0..1);
    }
    queue.submit([enc.finish()]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pq_eotf_and_oetf_roundtrip_across_hdr10_range() {
        for nits in [0.0_f32, 10.0, 100.0, 203.0, 1000.0, 4000.0, 10_000.0] {
            let encoded = pq_oetf(nits);
            let decoded = pq_eotf(encoded);
            assert!(
                (decoded - nits).abs() <= (nits * 0.002).max(0.05),
                "PQ roundtrip drift at {nits} nits: got {decoded}"
            );
        }
    }

    #[test]
    fn bt2020_to_bt709_preserves_d65_white_and_aces_is_monotonic() {
        let white = bt2020_to_bt709([1.0, 1.0, 1.0]);
        for c in white {
            assert!((c - 1.0).abs() < 0.001, "white point drift: {white:?}");
        }
        let mut prev = 0.0_f32;
        for step in 1..=20 {
            let nits = step as f32 * 500.0;
            let pq = pq_oetf(nits);
            let word = pack_rgb10a2(pq, pq, pq, 1.0);
            let rgba = hdr10_to_sdr_rgba8_cpu(&[word], 1, 1, 203.0);
            let luma = f32::from(rgba[0]);
            assert!(luma >= prev, "non-monotonic tone-mapping at {nits} nits");
            prev = luma;
        }
        assert!(prev >= 245.0, "10000 nits peak should map near SDR white");
    }

    #[test]
    fn i420_and_nv12_cpu_match_on_bt601_bt709_and_bt2020() {
        let (w, h) = (8u32, 8u32);
        let y: Vec<u8> = (0..w * h).map(|i| 16 + ((i * 3) % 219) as u8).collect();
        let u: Vec<u8> = (0..(w / 2) * (h / 2)).map(|i| 64 + (i * 7) as u8).collect();
        let v: Vec<u8> = (0..(w / 2) * (h / 2))
            .map(|i| 192 - (i * 5) as u8)
            .collect();
        let mut uv = Vec::with_capacity(u.len() * 2);
        for (&cu, &cv) in u.iter().zip(v.iter()) {
            uv.push(cu);
            uv.push(cv);
        }
        for matrix in [
            ColorMatrix::Bt601Limited,
            ColorMatrix::Bt601Full,
            ColorMatrix::Bt709Limited,
            ColorMatrix::Bt709Full,
            ColorMatrix::Bt2020Limited,
            ColorMatrix::Bt2020Full,
        ] {
            let a = i420_to_rgba_cpu(&y, &u, &v, w, h, matrix);
            let b = nv12_to_rgba_cpu(&y, &uv, w, h, matrix);
            assert_eq!(a, b, "I420 and NV12 mismatch for {matrix:?}");
        }
    }

    #[test]
    fn gpu_video_pipeline_matches_cpu_and_pools_shared_textures_when_adapter_exists() {
        let Ok(mut conv) = GpuVideoConverter::new(true) else {
            return;
        };
        let (w, h) = (16u32, 16u32);
        let y: Vec<u8> = (0..w * h).map(|i| 16 + ((i * 5) % 219) as u8).collect();
        let u: Vec<u8> = (0..(w / 2) * (h / 2))
            .map(|i| 80 + (i % 96) as u8)
            .collect();
        let v: Vec<u8> = (0..(w / 2) * (h / 2))
            .map(|i| 180 - (i % 96) as u8)
            .collect();
        let mut uv = Vec::with_capacity(u.len() * 2);
        for (&cu, &cv) in u.iter().zip(v.iter()) {
            uv.push(cu);
            uv.push(cv);
        }

        // I420 GPU vs CPU parity + SharedTextureHandle sharing
        let tex1 = conv.convert_i420(&y, &u, &v, w, h, ColorMatrix::Bt709Limited);
        let shared = tex1.clone();
        assert_eq!(tex1.share_count(), 2);
        let gpu_i420 = conv.readback_rgba8(&shared).expect("readback");
        let cpu_i420 = i420_to_rgba_cpu(&y, &u, &v, w, h, ColorMatrix::Bt709Limited);
        let max_diff = gpu_i420
            .iter()
            .zip(cpu_i420.iter())
            .map(|(&a, &b)| a.abs_diff(b))
            .max()
            .unwrap_or(0);
        assert!(max_diff <= 2, "I420 GPU/CPU max diff {max_diff}");

        // Return to pool once shared clone is dropped, then verify pool hit on NV12
        drop(shared);
        conv.pool.release(tex1);
        assert_eq!(conv.pool.stats().pooled_count, 1);

        let tex2 = conv.convert_nv12(&y, &uv, w, h, ColorMatrix::Bt709Limited);
        assert_eq!(conv.pool.stats().hits, 1);
        let gpu_nv12 = conv.readback_rgba8(&tex2).expect("readback");
        let nv12_diff = gpu_nv12
            .iter()
            .zip(cpu_i420.iter())
            .map(|(&a, &b)| a.abs_diff(b))
            .max()
            .unwrap_or(0);
        assert!(nv12_diff <= 2, "NV12 GPU/CPU max diff {nv12_diff}");
        conv.pool.release(tex2);

        if conv.hdr_capabilities.supports_hdr10_pipeline() {
            let hdr_pixels: Vec<u32> = (0..w * h)
                .map(|i| {
                    let nits = 50.0 + (i as f32 / (w * h) as f32) * 2000.0;
                    let pq = pq_oetf(nits);
                    pack_rgb10a2(pq, pq * 0.85, pq * 0.7, 1.0)
                })
                .collect();
            let tex_hdr = conv.tonemap_hdr10(&hdr_pixels, w, h, 203.0);
            let gpu_sdr = conv.readback_rgba8(&tex_hdr).expect("hdr readback");
            let cpu_sdr = hdr10_to_sdr_rgba8_cpu(&hdr_pixels, w, h, 203.0);
            let hdr_diff = gpu_sdr
                .iter()
                .zip(cpu_sdr.iter())
                .map(|(&a, &b)| a.abs_diff(b))
                .max()
                .unwrap_or(0);
            assert!(hdr_diff <= 3, "HDR10 GPU/CPU max diff {hdr_diff}");
        }
    }
}
