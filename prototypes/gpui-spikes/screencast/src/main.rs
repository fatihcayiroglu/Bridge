//! screencast-probe: Linux screen share + system audio capture feasibility (spike 4).
//!
//!   screencast-probe [--seconds 10] [--out DIR] [--video portal|node:<id>|none]
//!                    [--audio monitor|none] [--cursor embedded|hidden|metadata]
//!
//! video=portal : org.freedesktop.portal.ScreenCast (CreateSession -> SelectSources -> Start ->
//!                OpenPipeWireRemote), then a PipeWire video stream on the returned node.
//!                The desktop shows a "share your screen" dialog: pick a monitor, press Share.
//! video=node:N : skip the portal and consume PipeWire node N directly (lab testing).
//! audio=monitor: PipeWire capture stream with stream.capture.sink=true (default sink monitor,
//!                i.e. "system audio"); no portal needed (the portal has no audio source).
//!
//! Measures: negotiated format/size/framerate, frames, fps, inter-frame interval percentiles,
//! compositor PTS -> application latency (SPA_META_Header pts vs CLOCK_MONOTONIC), buffer
//! memory types (MemPtr/MemFd/DmaBuf); audio sample rate, RMS/peak, dominant frequency estimate.

use std::{
    cell::RefCell,
    os::fd::OwnedFd,
    rc::Rc,
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result};
use pipewire as pw;
use pw::spa;
use serde_json::{Value, json};

fn monotonic_ns() -> i64 {
    let mut ts = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
    ts.tv_sec * 1_000_000_000 + ts.tv_nsec
}

fn percentile(v: &mut [f64], p: f64) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    Some(v[((v.len() - 1) as f64 * p).round() as usize])
}

#[derive(Default)]
struct VideoStats {
    format: Option<String>,
    size: Option<(u32, u32)>,
    framerate: Option<(u32, u32)>,
    frames: u64,
    empty_buffers: u64,
    first: Option<Instant>,
    last: Option<Instant>,
    intervals_ms: Vec<f64>,
    latency_ms: Vec<f64>,
    data_types: std::collections::BTreeMap<String, u64>,
    chunk_bytes_last: u32,
    states: Vec<String>,
}

#[derive(Default)]
struct AudioStats {
    format: Option<String>,
    rate: u32,
    channels: u32,
    frames: u64,
    buffers: u64,
    sum_sq: f64,
    peak: f32,
    zero_crossings: u64,
    last_sample: f32,
    first: Option<Instant>,
    last: Option<Instant>,
    states: Vec<String>,
}

fn video_format_pod() -> Vec<u8> {
    use spa::param::format::{FormatProperties, MediaSubtype, MediaType};
    use spa::param::video::VideoFormat;
    use spa::utils::{Fraction, Rectangle};
    let obj = spa::pod::object!(
        spa::utils::SpaTypes::ObjectParamFormat,
        spa::param::ParamType::EnumFormat,
        spa::pod::property!(FormatProperties::MediaType, Id, MediaType::Video),
        spa::pod::property!(FormatProperties::MediaSubtype, Id, MediaSubtype::Raw),
        spa::pod::property!(
            FormatProperties::VideoFormat,
            Choice,
            Enum,
            Id,
            VideoFormat::BGRx,
            VideoFormat::BGRx,
            VideoFormat::RGBx,
            VideoFormat::BGRA,
            VideoFormat::RGBA,
            VideoFormat::RGB,
            VideoFormat::I420,
            VideoFormat::YUY2
        ),
        spa::pod::property!(
            FormatProperties::VideoSize,
            Choice,
            Range,
            Rectangle,
            Rectangle { width: 1920, height: 1080 },
            Rectangle { width: 1, height: 1 },
            Rectangle { width: 8192, height: 8192 }
        ),
        spa::pod::property!(
            FormatProperties::VideoFramerate,
            Choice,
            Range,
            Fraction,
            Fraction { num: 60, denom: 1 },
            Fraction { num: 0, denom: 1 },
            Fraction { num: 1000, denom: 1 }
        ),
    );
    spa::pod::serialize::PodSerializer::serialize(std::io::Cursor::new(Vec::new()), &spa::pod::Value::Object(obj))
        .unwrap()
        .0
        .into_inner()
}

/// SPA_PARAM_Meta asking for spa_meta_header (carries the compositor's PTS).
fn meta_header_pod() -> Vec<u8> {
    let obj = spa::pod::Object {
        type_: spa::sys::SPA_TYPE_OBJECT_ParamMeta,
        id: spa::sys::SPA_PARAM_Meta,
        properties: vec![
            spa::pod::Property {
                key: spa::sys::SPA_PARAM_META_type,
                flags: spa::pod::PropertyFlags::empty(),
                value: spa::pod::Value::Id(spa::utils::Id(spa::sys::SPA_META_Header)),
            },
            spa::pod::Property {
                key: spa::sys::SPA_PARAM_META_size,
                flags: spa::pod::PropertyFlags::empty(),
                value: spa::pod::Value::Int(std::mem::size_of::<spa::sys::spa_meta_header>() as i32),
            },
        ],
    };
    spa::pod::serialize::PodSerializer::serialize(std::io::Cursor::new(Vec::new()), &spa::pod::Value::Object(obj))
        .unwrap()
        .0
        .into_inner()
}

fn audio_format_pod() -> Vec<u8> {
    let mut info = spa::param::audio::AudioInfoRaw::new();
    info.set_format(spa::param::audio::AudioFormat::F32LE);
    info.set_rate(48000);
    info.set_channels(2);
    let obj = spa::pod::Object {
        type_: spa::utils::SpaTypes::ObjectParamFormat.as_raw(),
        id: spa::param::ParamType::EnumFormat.as_raw(),
        properties: info.into(),
    };
    spa::pod::serialize::PodSerializer::serialize(std::io::Cursor::new(Vec::new()), &spa::pod::Value::Object(obj))
        .unwrap()
        .0
        .into_inner()
}

/// Runs the PipeWire main loop for `seconds` on the current thread.
fn capture(fd: Option<OwnedFd>, video_node: Option<u32>, audio: bool, seconds: u64) -> Result<Value> {
    pw::init();
    let mainloop = pw::main_loop::MainLoop::new(None)?;
    let context = pw::context::Context::new(&mainloop)?;
    let core = match fd {
        Some(fd) => context.connect_fd(fd, None)?,
        None => context.connect(None)?,
    };
    let t_start = Instant::now();
    let video = Rc::new(RefCell::new(VideoStats::default()));
    let audio_stats = Rc::new(RefCell::new(AudioStats::default()));

    // ── video ──
    let mut _video_keep = None;
    if let Some(node) = video_node {
        let stream = pw::stream::Stream::new(
            &core,
            "bridge-screencast-probe",
            pw::properties::properties! {
                *pw::keys::MEDIA_TYPE => "Video",
                *pw::keys::MEDIA_CATEGORY => "Capture",
                *pw::keys::MEDIA_ROLE => "Screen",
            },
        )?;
        let (v1, v2, v3) = (video.clone(), video.clone(), video.clone());
        let listener = stream
            .add_local_listener_with_user_data(())
            .state_changed(move |_, _, old, new| {
                v1.borrow_mut().states.push(format!("{old:?} -> {new:?}"));
            })
            .param_changed(move |stream, _, id, param| {
                let Some(param) = param else { return };
                if id != spa::param::ParamType::Format.as_raw() {
                    return;
                }
                let mut info = spa::param::video::VideoInfoRaw::new();
                if info.parse(param).is_ok() {
                    let mut v = v2.borrow_mut();
                    v.format = Some(format!("{:?}", info.format()));
                    v.size = Some((info.size().width, info.size().height));
                    v.framerate = Some((info.framerate().num, info.framerate().denom));
                }
                let meta = meta_header_pod();
                let mut params = [spa::pod::Pod::from_bytes(&meta).unwrap()];
                let _ = stream.update_params(&mut params);
            })
            .process(move |stream, _| {
                let now = Instant::now();
                let now_ns = monotonic_ns();
                let mut v = v3.borrow_mut();
                unsafe {
                    let b = stream.dequeue_raw_buffer();
                    if b.is_null() {
                        return;
                    }
                    let sb = (*b).buffer;
                    let mut pts = None;
                    for i in 0..(*sb).n_metas as usize {
                        let m = (*sb).metas.add(i);
                        if (*m).type_ == spa::sys::SPA_META_Header && !(*m).data.is_null() {
                            let h = (*m).data as *const spa::sys::spa_meta_header;
                            pts = Some((*h).pts);
                        }
                    }
                    if (*sb).n_datas > 0 {
                        let d = (*sb).datas;
                        let ty = match (*d).type_ {
                            spa::sys::SPA_DATA_MemPtr => "MemPtr",
                            spa::sys::SPA_DATA_MemFd => "MemFd",
                            spa::sys::SPA_DATA_DmaBuf => "DmaBuf",
                            _ => "Other",
                        };
                        *v.data_types.entry(ty.into()).or_default() += 1;
                        let chunk = (*d).chunk;
                        let size = if chunk.is_null() { 0 } else { (*chunk).size };
                        v.chunk_bytes_last = size;
                        if size == 0 && ty != "DmaBuf" {
                            v.empty_buffers += 1;
                        }
                    }
                    stream.queue_raw_buffer(b);
                    if let Some(pts) = pts.filter(|p| *p > 0) {
                        v.latency_ms.push((now_ns - pts) as f64 / 1e6);
                    }
                }
                if let Some(last) = v.last {
                    v.intervals_ms.push((now - last).as_secs_f64() * 1000.0);
                }
                v.first.get_or_insert(now);
                v.last = Some(now);
                v.frames += 1;
            })
            .register()?;
        let pod = video_format_pod();
        let mut params = [spa::pod::Pod::from_bytes(&pod).unwrap()];
        stream.connect(
            spa::utils::Direction::Input,
            Some(node),
            pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS,
            &mut params,
        )?;
        _video_keep = Some((stream, listener));
    }

    // ── system audio (default sink monitor) ──
    let mut _audio_keep = None;
    if audio {
        let stream = pw::stream::Stream::new(
            &core,
            "bridge-system-audio-probe",
            pw::properties::properties! {
                *pw::keys::MEDIA_TYPE => "Audio",
                *pw::keys::MEDIA_CATEGORY => "Capture",
                *pw::keys::MEDIA_ROLE => "Music",
                "stream.capture.sink" => "true",
            },
        )?;
        let (a1, a2, a3) = (audio_stats.clone(), audio_stats.clone(), audio_stats.clone());
        let listener = stream
            .add_local_listener_with_user_data(())
            .state_changed(move |_, _, old, new| {
                a1.borrow_mut().states.push(format!("{old:?} -> {new:?}"));
            })
            .param_changed(move |_, _, id, param| {
                let Some(param) = param else { return };
                if id != spa::param::ParamType::Format.as_raw() {
                    return;
                }
                let mut info = spa::param::audio::AudioInfoRaw::new();
                if info.parse(param).is_ok() {
                    let mut a = a2.borrow_mut();
                    a.format = Some(format!("{:?}", info.format()));
                    a.rate = info.rate();
                    a.channels = info.channels();
                }
            })
            .process(move |stream, _| {
                let Some(mut buffer) = stream.dequeue_buffer() else { return };
                let mut a = a3.borrow_mut();
                let now = Instant::now();
                a.first.get_or_insert(now);
                a.last = Some(now);
                a.buffers += 1;
                let channels = a.channels.max(1) as usize;
                let datas = buffer.datas_mut();
                if datas.is_empty() {
                    return;
                }
                let d = &mut datas[0];
                let n = d.chunk().size() as usize;
                if let Some(bytes) = d.data() {
                    let bytes = &bytes[..n.min(bytes.len())];
                    let samples = bytes.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]));
                    for (i, s) in samples.enumerate() {
                        if i % channels != 0 {
                            continue; // first channel only
                        }
                        a.frames += 1;
                        a.sum_sq += (s as f64) * (s as f64);
                        a.peak = a.peak.max(s.abs());
                        if (s < 0.0) != (a.last_sample < 0.0) {
                            a.zero_crossings += 1;
                        }
                        a.last_sample = s;
                    }
                }
            })
            .register()?;
        let pod = audio_format_pod();
        let mut params = [spa::pod::Pod::from_bytes(&pod).unwrap()];
        stream.connect(
            spa::utils::Direction::Input,
            None,
            pw::stream::StreamFlags::AUTOCONNECT | pw::stream::StreamFlags::MAP_BUFFERS | pw::stream::StreamFlags::RT_PROCESS,
            &mut params,
        )?;
        _audio_keep = Some((stream, listener));
    }

    let ml = mainloop.clone();
    let timer = mainloop.loop_().add_timer(move |_| ml.quit());
    timer.update_timer(Some(Duration::from_secs(seconds)), None).into_result()?;
    mainloop.run();

    let mut out = json!({ "capture_wall_s": t_start.elapsed().as_secs_f64() });
    if video_node.is_some() {
        let mut v = video.borrow_mut();
        let span = match (v.first, v.last) {
            (Some(a), Some(b)) => (b - a).as_secs_f64(),
            _ => 0.0,
        };
        let fps = if span > 0.0 { (v.frames.saturating_sub(1)) as f64 / span } else { 0.0 };
        let mut iv = v.intervals_ms.clone();
        let mut lat = v.latency_ms.clone();
        let lat_p50 = percentile(&mut lat, 0.5);
        let lat_p95 = percentile(&mut lat, 0.95);
        out["video"] = json!({
            "node": video_node, "format": v.format, "size": v.size, "negotiated_framerate": v.framerate,
            "frames": v.frames, "fps": fps, "empty_buffers": v.empty_buffers, "data_types": v.data_types,
            "last_chunk_bytes": v.chunk_bytes_last,
            "interval_ms": { "p50": percentile(&mut iv, 0.5), "p95": percentile(&mut iv, 0.95), "max": percentile(&mut iv, 1.0) },
            "pts_to_app": {
                // (arrival CLOCK_MONOTONIC - producer PTS). GNOME/KDE compositors stamp CLOCK_MONOTONIC,
                // so the offset is the capture->app latency; other producers (e.g. GStreamer) use
                // their own clock, then only the jitter is meaningful.
                "samples": lat.len(),
                "offset_p50_ms": lat_p50,
                "offset_p95_ms": lat_p95,
                "jitter_p95_minus_p50_ms": lat_p50.zip(lat_p95).map(|(a, b)| b - a),
                "clock_domain_is_monotonic": lat_p50.map(|x| (-1000.0..10_000.0).contains(&x)),
            },
            "states": v.states,
        });
    }
    if audio {
        let a = audio_stats.borrow();
        let span = match (a.first, a.last) {
            (Some(x), Some(y)) => (y - x).as_secs_f64(),
            _ => 0.0,
        };
        out["system_audio"] = json!({
            "format": a.format, "rate": a.rate, "channels": a.channels, "buffers": a.buffers,
            "frames": a.frames, "effective_rate_hz": if span > 0.0 { a.frames as f64 / span } else { 0.0 },
            "rms": if a.frames > 0 { (a.sum_sq / a.frames as f64).sqrt() } else { 0.0 },
            "peak": a.peak,
            "estimated_frequency_hz": if a.rate > 0 && a.frames > 0 { a.zero_crossings as f64 / 2.0 / (a.frames as f64 / a.rate as f64) } else { 0.0 },
            "states": a.states,
        });
    }
    Ok(out)
}

async fn run_portal(cursor: &str, seconds: u64, audio: bool) -> Result<Value> {
    use ashpd::desktop::{
        PersistMode,
        screencast::{CursorMode, Screencast, SourceType},
    };
    let t0 = Instant::now();
    let mut steps = serde_json::Map::new();
    let mut mark = |n: &str| {
        steps.insert(n.into(), json!(t0.elapsed().as_secs_f64() * 1000.0));
    };
    let proxy = Screencast::new().await.context("ScreenCast portal proxy")?;
    let source_types = proxy.available_source_types().await.ok().map(|t| format!("{t:?}"));
    let cursor_modes = proxy.available_cursor_modes().await.ok().map(|t| format!("{t:?}"));
    mark("proxy");
    let session = proxy.create_session().await.context("CreateSession")?;
    mark("create_session");
    let cm = match cursor {
        "hidden" => CursorMode::Hidden,
        "metadata" => CursorMode::Metadata,
        _ => CursorMode::Embedded,
    };
    proxy
        .select_sources(&session, cm, SourceType::Monitor | SourceType::Window, false, None, PersistMode::DoNot)
        .await
        .context("SelectSources")?;
    mark("select_sources");
    eprintln!(">>> The desktop now asks what to share: pick a screen and press Share.");
    let response = proxy.start(&session, None).await.context("Start")?.response().context("Start response (dialog cancelled?)")?;
    mark("start_user_confirmed");
    let streams: Vec<Value> = response
        .streams()
        .iter()
        .map(|s| json!({ "node": s.pipe_wire_node_id(), "size": s.size(), "position": s.position(), "source_type": format!("{:?}", s.source_type()) }))
        .collect();
    let node = response.streams().first().context("no streams")?.pipe_wire_node_id();
    let fd = proxy.open_pipe_wire_remote(&session).await.context("OpenPipeWireRemote")?;
    mark("open_pipewire_remote");
    // The portal's PipeWire remote only exposes the shared node; system audio uses the normal daemon.
    let video = tokio::task::spawn_blocking(move || capture(Some(fd), Some(node), false, seconds));
    let sys_audio = tokio::task::spawn_blocking(move || if audio { capture(None, None, true, seconds).map(Some) } else { Ok(None) });
    let (video, sys_audio) = (video.await?, sys_audio.await?);
    let _ = session.close().await;
    Ok(json!({
        "portal": { "available_source_types": source_types, "available_cursor_modes": cursor_modes, "steps_ms": steps, "streams": streams },
        "capture": video.map_err(|e| format!("{e:#}")).map_or_else(Value::String, |v| v),
        "audio_capture": sys_audio.map_err(|e| format!("{e:#}")).map_or_else(Value::String, |v| v.unwrap_or(Value::Null)),
    }))
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let arg = |n: &str| args.iter().position(|a| a == n).and_then(|i| args.get(i + 1)).cloned();
    let seconds: u64 = arg("--seconds").and_then(|s| s.parse().ok()).unwrap_or(10);
    let out = arg("--out");
    let video = arg("--video").unwrap_or("portal".into());
    let audio = arg("--audio").unwrap_or("monitor".into()) == "monitor";
    let cursor = arg("--cursor").unwrap_or("embedded".into());

    let result = if video == "portal" {
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
        rt.block_on(run_portal(&cursor, seconds, audio))
    } else {
        let node = video.strip_prefix("node:").and_then(|n| n.parse().ok());
        capture(None, node, audio, seconds)
    };
    let report = match result {
        Ok(v) => json!({ "ok": true, "mode": video, "result": v }),
        Err(e) => json!({ "ok": false, "mode": video, "error": format!("{e:#}") }),
    };
    let text = serde_json::to_string_pretty(&report)?;
    println!("{text}");
    if let Some(dir) = out {
        std::fs::create_dir_all(&dir)?;
        std::fs::write(format!("{dir}/screencast-result.json"), &text)?;
    }
    Ok(())
}
