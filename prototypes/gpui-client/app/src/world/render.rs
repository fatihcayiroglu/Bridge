//! Draws the world on its own thread, so a slow frame never holds up the window.
//!
//! wgpu when there is an adapter, the CPU rasteriser otherwise or once the GPU fails. Only the newest
//! scene is drawn; while a frame is in the works the view keeps the previous picture.

use std::{
    sync::{
        Arc,
        mpsc::{Receiver, SyncSender, TryRecvError, sync_channel},
    },
    thread::JoinHandle,
};

use bridge_game_core::scene::Scene;
use bridge_gpu3d::GpuRenderer;
use bridge_soft3d::{Camera, Framebuffer, Meshes, view_projection};
use gpui::RenderImage;

/// Of the room the picture has in the window; every size it is drawn in has the same form.
pub const WIDTH: f32 = 576.;
pub const HEIGHT: f32 = 324.;

/// One picture and the names in it.
pub struct Frame {
    pub image: Arc<RenderImage>,
    /// Text with its place in the picture, 0..1 from the top left.
    pub labels: Vec<(String, [f32; 2])>,
}

struct Job {
    scene: Scene,
    labels: Vec<(String, [f64; 3])>,
    size: (u32, u32),
}

/// Dropping it ends its thread and waits for that: a graphics driver still in use while the process
/// exits crashes it.
pub struct Renderer {
    /// `None` only while dropping.
    jobs: Option<SyncSender<Job>>,
    frames: Receiver<Frame>,
    thread: Option<JoinHandle<()>>,
    busy: bool,
}

impl Drop for Renderer {
    fn drop(&mut self) {
        self.jobs = None;
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Renderer {
    /// `None` when the system refuses a thread.
    pub fn start() -> Option<Self> {
        let (jobs, queue) = sync_channel::<Job>(1);
        let (done, frames) = sync_channel(1);
        let thread = std::thread::Builder::new()
            .name("bridge-world-3d".into())
            .spawn(move || run(&queue, &done))
            .ok()?;
        Some(Self {
            jobs: Some(jobs),
            frames,
            thread: Some(thread),
            busy: false,
        })
    }

    /// Hands over the scene; `false` while another one is still being drawn.
    pub fn draw(
        &mut self,
        scene: &Scene,
        labels: Vec<(String, [f64; 3])>,
        size: (u32, u32),
    ) -> bool {
        if self.busy {
            return false;
        }
        let job = Job {
            scene: scene.clone(),
            labels,
            size,
        };
        let jobs = self.jobs.as_ref();
        self.busy = jobs.is_some_and(|jobs| jobs.try_send(job).is_ok());
        self.busy
    }

    /// The finished picture, if there is a new one. `Err` once the thread is gone.
    pub fn frame(&mut self) -> Result<Option<Frame>, ()> {
        match self.frames.try_recv() {
            Ok(frame) => {
                self.busy = false;
                Ok(Some(frame))
            }
            Err(TryRecvError::Empty) => Ok(None),
            Err(TryRecvError::Disconnected) => Err(()),
        }
    }
}

fn run(queue: &Receiver<Job>, done: &SyncSender<Frame>) {
    let meshes = Meshes::new(12, 14);
    let camera = Camera::default();
    let mut size = (0, 0);
    let mut gpu = None;
    let mut cpu = Framebuffer::new(0, 0);
    while let Ok(job) = queue.recv() {
        if size != job.size {
            size = job.size;
            gpu = GpuRenderer::new(size.0, size.1, &meshes).ok();
            cpu = Framebuffer::new(size.0, size.1);
        }
        let drawn = gpu
            .as_mut()
            .is_some_and(|gpu| gpu.render(&job.scene, &camera).is_ok());
        if !drawn {
            gpu = None;
            cpu.render(&job.scene, &camera, &meshes);
        }
        let mut pixels = gpu.as_ref().map_or(&cpu.rgba, |gpu| &gpu.rgba).clone();
        // GPUI textures are BGRA.
        for px in pixels.as_chunks_mut::<4>().0 {
            px.swap(0, 2);
        }
        let Some(buffer) = image::RgbaImage::from_raw(size.0, size.1, pixels) else {
            return;
        };
        let frame = Frame {
            image: Arc::new(RenderImage::new([image::Frame::new(buffer)])),
            labels: place(&job, &camera),
        };
        if done.send(frame).is_err() {
            return;
        }
    }
}

/// Where the labels are in the picture; those behind the camera or outside are dropped.
fn place(job: &Job, camera: &Camera) -> Vec<(String, [f32; 2])> {
    let m = view_projection(&job.scene, camera, WIDTH / HEIGHT);
    let labels = job.labels.iter().filter_map(|(text, p)| {
        let p = p.map(|v| v as f32);
        let row = |r: usize| m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r];
        let w = row(3);
        let at = [0.5 + row(0) / w / 2.0, 0.5 - row(1) / w / 2.0];
        let inside = w > 0.1 && at.iter().all(|v| (0.0..=1.0).contains(v));
        inside.then(|| (text.clone(), at))
    });
    labels.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use bridge_game_core::{
        avatar::{Appearance, Pose},
        kit::Vec2,
        world,
    };
    use std::time::{Duration, Instant};

    /// Whatever this machine has, a picture arrives, and the label is over the person.
    #[test]
    fn a_scene_becomes_a_picture_with_labels_in_place() {
        let mut renderer = Renderer::start().unwrap();
        let centre = Vec2::new(0.0, 0.0);
        let scene = |people: &[_]| world::scene(centre, people);
        let person = (Pose::default(), Appearance::default(), true);
        let size = (720, 405);
        let mut picture = |people: &[_], labels: Vec<_>, size| {
            assert!(renderer.draw(&scene(people), labels, size));
            assert!(
                !renderer.draw(&scene(people), vec![], size),
                "one at a time"
            );
            let started = Instant::now();
            loop {
                if let Some(frame) = renderer.frame().unwrap() {
                    return frame;
                }
                assert!(started.elapsed() < Duration::from_secs(60), "no picture");
                std::thread::sleep(Duration::from_millis(5));
            }
        };
        let over = |name: &str, p| (name.to_owned(), p);
        let labels = vec![
            over("here", [0.0, 2.55, 0.0]),
            over("far to the side", [90.0, 0.0, 0.0]),
            over("behind the camera", [0.0, 0.0, 300.0]),
        ];
        let with = picture(&[person], labels, size);
        let without = picture(&[], vec![], size);
        let [(name, [x, y])] = &with.labels[..] else {
            panic!("{:?}", with.labels)
        };
        assert_eq!(name, "here");
        assert!((x - 0.5).abs() < 0.01 && (0.2..0.5).contains(y), "{x} {y}");
        let bytes = |f: &Frame| f.image.as_bytes(0).unwrap().to_vec();
        let (a, b) = (bytes(&with), bytes(&without));
        let changed: Vec<usize> = (0..a.len() / 4)
            .filter(|i| a[i * 4..][..4] != b[i * 4..][..4])
            .collect();
        assert!(
            changed.len() > 200,
            "the avatar is drawn: {}",
            changed.len()
        );
        let top = changed[0] / size.0 as usize;
        let label_row = (y * size.1 as f32) as usize;
        assert!(
            (label_row..label_row + 40).contains(&top),
            "{top} {label_row}"
        );
        // Another number of points, chosen while the world is open.
        let fine = picture(&[person], vec![], (1152, 648));
        assert_eq!(bytes(&fine).len(), 1152 * 648 * 4);
    }
}
