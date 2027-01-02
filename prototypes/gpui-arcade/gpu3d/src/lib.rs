//! GPU renderer for the `bridge-game-core` scene contract, on wgpu.
//!
//! Draws exactly what `bridge-soft3d` draws: the same unit meshes, the same
//! view-projection (`soft3d::view_projection`), the same `translate · rotateY ·
//! scale` model matrix and the same flat Lambert term
//! `c * (0.38 + 0.62 * max(n·l, 0))` from the triangle's mean normal. Only the
//! rasterisation moves to the GPU (Vulkan, Metal, DX12 or GLES), with a real
//! depth buffer and hardware clipping.
//!
//! Frames are rendered offscreen and read back as tightly packed RGBA8, the
//! same format as `Framebuffer::rgba`, because GPUI 0.2.2 has no API to share a
//! GPU texture with an element: the window shows each frame as a `RenderImage`.
//! Drawing happens on the GPU; the copy back to memory is the price of that.

use std::fmt;
use std::sync::mpsc;
use std::task::{Context, Poll, Waker};

use bridge_game_core::scene::{Scene, Shape};
use bridge_soft3d::{Camera, Meshes, SKY, Stats, Vert, model, view_projection};

pub mod video_pipeline;

const SHADER: &str = r"
struct Globals { vp: mat4x4<f32>, light: vec4<f32> };
@group(0) @binding(0) var<uniform> g: Globals;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) @interpolate(flat) color: vec4<f32>,
};

@vertex
fn vs(
    @location(0) p: vec3<f32>,
    @location(1) n: vec3<f32>,
    @location(2) m0: vec4<f32>,
    @location(3) m1: vec4<f32>,
    @location(4) m2: vec4<f32>,
    @location(5) m3: vec4<f32>,
    @location(6) c: vec4<f32>,
) -> VsOut {
    let m = mat4x4<f32>(m0, m1, m2, m3);
    // mat3(m) * n, as soft3d and the WebGL shader do (n is the triangle's summed normal).
    let wn = normalize((m * vec4<f32>(n, 0.0)).xyz);
    let k = 0.38 + 0.62 * max(dot(wn, g.light.xyz), 0.0);
    var clip = g.vp * m * vec4<f32>(p, 1.0);
    // The projection is OpenGL's (z in -w..w); wgpu wants 0..w.
    clip.z = (clip.z + clip.w) * 0.5;
    var o: VsOut;
    o.pos = clip;
    o.color = vec4<f32>(clamp(c.rgb * k, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
    return o;
}

@fragment
fn fs(i: VsOut) -> @location(0) vec4<f32> {
    return i.color;
}
";

/// Bytes per vertex: position and summed face normal.
const VERTEX_BYTES: u64 = 6 * 4;
/// Bytes per instance: model matrix (16 floats) and base colour (4 floats).
const INSTANCE_BYTES: u64 = 20 * 4;
const GLOBALS_BYTES: u64 = 20 * 4;
const DEPTH: wgpu::TextureFormat = wgpu::TextureFormat::Depth32Float;
const COLOR: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

/// Why the GPU renderer could not start or finish a frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// No adapter on any enabled backend (no driver, or only non-conformant ones).
    NoAdapter(String),
    Device(String),
    Readback(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoAdapter(e) => write!(f, "no GPU adapter: {e}"),
            Self::Device(e) => write!(f, "GPU device: {e}"),
            Self::Readback(e) => write!(f, "GPU readback: {e}"),
        }
    }
}

impl std::error::Error for Error {}

/// Every adapter wgpu can see, as `name (backend, type)`; for logs and evidence.
pub fn list_adapters() -> Vec<String> {
    let instance =
        wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
    block_on(instance.enumerate_adapters(wgpu::Backends::all()))
        .iter()
        .map(|a| describe(&a.get_info()))
        .collect()
}

fn describe(info: &wgpu::AdapterInfo) -> String {
    format!("{} ({:?}, {:?})", info.name, info.backend, info.device_type)
}

/// Offscreen wgpu renderer with a CPU-side RGBA8 copy of the last frame.
pub struct GpuRenderer {
    pub width: u32,
    pub height: u32,
    /// The last frame, tightly packed RGBA8 (same layout as `Framebuffer::rgba`).
    pub rgba: Vec<u8>,
    info: wgpu::AdapterInfo,
    device: wgpu::Device,
    queue: wgpu::Queue,
    pipeline: wgpu::RenderPipeline,
    globals: wgpu::Buffer,
    bind_group: wgpu::BindGroup,
    vertices: wgpu::Buffer,
    /// First vertex and count of each shape's mesh in `vertices`: box, ball, cylinder.
    ranges: [(u32, u32); 3],
    instances: wgpu::Buffer,
    instance_capacity: u64,
    color: wgpu::Texture,
    color_view: wgpu::TextureView,
    depth_view: wgpu::TextureView,
    readback: wgpu::Buffer,
    padded_row: u32,
}

impl fmt::Debug for GpuRenderer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GpuRenderer")
            .field("adapter", &self.adapter())
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

impl GpuRenderer {
    /// Picks the best adapter (`WGPU_BACKEND` / `WGPU_ADAPTER_NAME` are honoured)
    /// and builds the pipeline. Fails, rather than silently using a CPU path, when
    /// there is no adapter; software drivers (lavapipe, WARP) are reported by
    /// [`GpuRenderer::is_software`].
    pub fn new(width: u32, height: u32, meshes: &Meshes) -> Result<Self, Error> {
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter = block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            apply_limit_buckets: false,
        }))
        .map_err(|e| Error::NoAdapter(e.to_string()))?;
        let info = adapter.get_info();
        let (device, queue) = block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("bridge-gpu3d"),
            required_limits:
                wgpu::Limits::downlevel_webgl2_defaults().using_resolution(adapter.limits()),
            ..Default::default()
        }))
        .map_err(|e| Error::Device(e.to_string()))?;

        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("bridge-gpu3d"),
            source: wgpu::ShaderSource::Wgsl(SHADER.into()),
        });
        let globals = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("globals"),
            size: GLOBALS_BYTES,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("globals"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("globals"),
            layout: &layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: globals.as_entire_binding(),
            }],
        });
        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("bridge-gpu3d"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let vertex_attributes = wgpu::vertex_attr_array![0 => Float32x3, 1 => Float32x3];
        let instance_attributes = wgpu::vertex_attr_array![
            2 => Float32x4, 3 => Float32x4, 4 => Float32x4, 5 => Float32x4, 6 => Float32x4
        ];
        let pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("bridge-gpu3d"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader,
                entry_point: Some("vs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[
                    Some(wgpu::VertexBufferLayout {
                        array_stride: VERTEX_BYTES,
                        step_mode: wgpu::VertexStepMode::Vertex,
                        attributes: &vertex_attributes,
                    }),
                    Some(wgpu::VertexBufferLayout {
                        array_stride: INSTANCE_BYTES,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &instance_attributes,
                    }),
                ],
            },
            // soft3d draws both windings, so no culling here either.
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: Some(wgpu::DepthStencilState {
                format: DEPTH,
                depth_write_enabled: Some(true),
                depth_compare: Some(wgpu::CompareFunction::Less),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader,
                entry_point: Some("fs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: COLOR,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });

        let (vertex_bytes, ranges) = pack_meshes(meshes);
        let vertices = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("meshes"),
            size: vertex_bytes.len() as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&vertices, 0, &vertex_bytes);
        let instance_capacity = 256;
        let instances = instance_buffer(&device, instance_capacity);
        let (color, color_view, depth_view, readback, padded_row) = targets(&device, width, height);
        Ok(Self {
            width,
            height,
            rgba: vec![0; (width as usize) * (height as usize) * 4],
            info,
            device,
            queue,
            pipeline,
            globals,
            bind_group,
            vertices,
            ranges,
            instances,
            instance_capacity,
            color,
            color_view,
            depth_view,
            readback,
            padded_row,
        })
    }

    /// The adapter in use, as `name (backend, type)`.
    pub fn adapter(&self) -> String {
        describe(&self.info)
    }

    /// True when the adapter is a CPU implementation (lavapipe, WARP, SwiftShader).
    pub fn is_software(&self) -> bool {
        self.info.device_type == wgpu::DeviceType::Cpu
    }

    /// Draws `scene` from `camera` and copies the frame into [`GpuRenderer::rgba`].
    /// `Stats::fragments` is not counted on the GPU and stays 0; `triangles`
    /// counts submitted mesh triangles (soft3d counts them after near clipping).
    pub fn render(&mut self, scene: &Scene, camera: &Camera) -> Result<Stats, Error> {
        let aspect = self.width as f32 / self.height.max(1) as f32;
        let vp = view_projection(scene, camera, aspect);
        let light = normalize([0.4, 1.0, 0.3]);
        let mut globals = Vec::with_capacity(GLOBALS_BYTES as usize);
        push_floats(&mut globals, &vp);
        push_floats(&mut globals, &[light[0], light[1], light[2], 0.0]);
        self.queue.write_buffer(&self.globals, 0, &globals);

        let count = scene.prims.len() as u64;
        if count > self.instance_capacity {
            self.instance_capacity = count.next_power_of_two();
            self.instances = instance_buffer(&self.device, self.instance_capacity);
        }
        let mut data = Vec::with_capacity((count * INSTANCE_BYTES) as usize);
        let mut triangles = 0;
        for prim in &scene.prims {
            push_floats(&mut data, &model(prim));
            push_floats(&mut data, &[prim.c[0], prim.c[1], prim.c[2], 1.0]);
            triangles += self.range(prim.shape).1 as usize / 3;
        }
        if !data.is_empty() {
            self.queue.write_buffer(&self.instances, 0, &data);
        }

        let mut encoder = self
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("frame"),
            });
        {
            let sky = |c: u8| f64::from(c) / 255.0;
            let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("scene"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &self.color_view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: sky(SKY[0]),
                            g: sky(SKY[1]),
                            b: sky(SKY[2]),
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &self.depth_view,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                ..Default::default()
            });
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &self.bind_group, &[]);
            pass.set_vertex_buffer(0, self.vertices.slice(..));
            pass.set_vertex_buffer(1, self.instances.slice(..));
            // One instanced draw per primitive keeps scene order, so equal-depth
            // ties resolve as in soft3d (the first primitive drawn wins).
            for (i, prim) in (0u32..).zip(&scene.prims) {
                let (first, len) = self.range(prim.shape);
                pass.draw(first..first + len, i..i + 1);
            }
        }
        encoder.copy_texture_to_buffer(
            self.color.as_image_copy(),
            wgpu::TexelCopyBufferInfo {
                buffer: &self.readback,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(self.padded_row),
                    rows_per_image: Some(self.height),
                },
            },
            wgpu::Extent3d {
                width: self.width,
                height: self.height,
                depth_or_array_layers: 1,
            },
        );
        self.queue.submit([encoder.finish()]);
        self.read_back()?;
        Ok(Stats {
            prims: scene.prims.len(),
            triangles,
            fragments: 0,
        })
    }

    fn range(&self, shape: Shape) -> (u32, u32) {
        self.ranges[match shape {
            Shape::Box => 0,
            Shape::Ball => 1,
            Shape::Cyl => 2,
        }]
    }

    fn read_back(&mut self) -> Result<(), Error> {
        let slice = self.readback.slice(..);
        let (tx, rx) = mpsc::channel();
        slice.map_async(wgpu::MapMode::Read, move |r| {
            tx.send(r).ok();
        });
        self.device
            .poll(wgpu::PollType::wait_indefinitely())
            .map_err(|e| Error::Readback(e.to_string()))?;
        rx.recv()
            .map_err(|e| Error::Readback(e.to_string()))?
            .map_err(|e| Error::Readback(e.to_string()))?;
        {
            let view = slice
                .get_mapped_range()
                .map_err(|e| Error::Readback(e.to_string()))?;
            let row = self.width as usize * 4;
            for (dst, src) in self
                .rgba
                .chunks_exact_mut(row)
                .zip(view.chunks(self.padded_row as usize))
            {
                dst.copy_from_slice(&src[..row]);
            }
        }
        self.readback.unmap();
        Ok(())
    }
}

/// All three unit meshes in one vertex buffer; each vertex carries its
/// triangle's summed normal so flat shading matches soft3d exactly.
fn pack_meshes(meshes: &Meshes) -> (Vec<u8>, [(u32, u32); 3]) {
    let mut bytes = Vec::new();
    let mut ranges = [(0, 0); 3];
    let mut first = 0u32;
    for (slot, shape) in [Shape::Box, Shape::Ball, Shape::Cyl]
        .into_iter()
        .enumerate()
    {
        let tris = meshes.get(shape).as_chunks::<3>().0;
        for tri in tris {
            let sum = tri.iter().fold([0.0f32; 3], |a, v: &Vert| {
                [a[0] + v.n[0], a[1] + v.n[1], a[2] + v.n[2]]
            });
            for v in tri {
                push_floats(&mut bytes, &v.p);
                push_floats(&mut bytes, &sum);
            }
        }
        let len = u32::try_from(tris.len() * 3).unwrap_or(u32::MAX);
        ranges[slot] = (first, len);
        first += len;
    }
    (bytes, ranges)
}

fn instance_buffer(device: &wgpu::Device, capacity: u64) -> wgpu::Buffer {
    device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("instances"),
        size: capacity * INSTANCE_BYTES,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

type Targets = (
    wgpu::Texture,
    wgpu::TextureView,
    wgpu::TextureView,
    wgpu::Buffer,
    u32,
);

fn targets(device: &wgpu::Device, width: u32, height: u32) -> Targets {
    let size = wgpu::Extent3d {
        width,
        height,
        depth_or_array_layers: 1,
    };
    let texture = |format, usage, label| {
        device.create_texture(&wgpu::TextureDescriptor {
            label: Some(label),
            size,
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format,
            usage,
            view_formats: &[],
        })
    };
    let color = texture(
        COLOR,
        wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC,
        "color",
    );
    let depth = texture(DEPTH, wgpu::TextureUsages::RENDER_ATTACHMENT, "depth");
    let color_view = color.create_view(&wgpu::TextureViewDescriptor::default());
    let depth_view = depth.create_view(&wgpu::TextureViewDescriptor::default());
    let padded_row = (width * 4).next_multiple_of(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT);
    let readback = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("readback"),
        size: u64::from(padded_row) * u64::from(height),
        usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    (color, color_view, depth_view, readback, padded_row)
}

fn push_floats(out: &mut Vec<u8>, values: &[f32]) {
    for v in values {
        out.extend_from_slice(&v.to_le_bytes());
    }
}

fn normalize(a: [f32; 3]) -> [f32; 3] {
    let l = (a[0] * a[0] + a[1] * a[1] + a[2] * a[2]).sqrt();
    [a[0] / l, a[1] / l, a[2] / l]
}

/// wgpu's native futures complete without a reactor; poll until ready.
fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = std::pin::pin!(future);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = future.as_mut().poll(&mut cx) {
            return v;
        }
        std::thread::yield_now();
    }
}
