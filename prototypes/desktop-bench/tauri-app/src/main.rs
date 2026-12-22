#![windows_subsystem = "windows"]
use std::io::Write;

#[tauri::command]
fn bench_write(app: tauri::AppHandle, line: String) {
    let Ok(path) = std::env::var("BENCH_OUT") else { return };
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
    if line.starts_with("done ") {
        app.exit(0);
    }
}

#[tauri::command]
fn bench_config() -> serde_json::Value {
    let scroll: f64 = std::env::var("BENCH_SCROLL_S").ok().and_then(|v| v.parse().ok()).unwrap_or(10.0);
    let mode = std::env::var("BENCH_MODE").unwrap_or_default();
    let stream: f64 = std::env::var("BENCH_STREAM_S").ok().and_then(|v| v.parse().ok()).unwrap_or(10.0);
    let cap: u64 = std::env::var("BENCH_CAP").ok().and_then(|v| v.parse().ok()).unwrap_or(0);
    serde_json::json!({ "scrollS": scroll, "mode": mode, "streamS": stream, "cap": cap })
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![bench_write, bench_config])
        .run(tauri::generate_context!())
        .expect("tauri run");
}
