// Shared by the native prototypes (included with #[path]).
use std::io::Write;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(serde::Deserialize, Clone)]
pub struct Message {
    pub a: String,
    pub c: String,
    pub t: String,
    pub x: String,
    pub f: bool,
}

pub const ROW: f32 = 64.0;
pub const WIDTH: f32 = 1200.0;
pub const HEIGHT: f32 = 800.0;
const IDLE_S: f64 = 5.0;
fn scroll_s() -> f64 {
    std::env::var("BENCH_SCROLL_S").ok().and_then(|v| v.parse().ok()).unwrap_or(10.0)
}
const SPEED: f64 = 3000.0;

pub fn load() -> Vec<Message> {
    let dir = std::env::var("BENCH_FIXTURE_DIR").expect("BENCH_FIXTURE_DIR");
    let text = std::fs::read_to_string(format!("{dir}/messages.json")).expect("fixture");
    serde_json::from_str(&text).expect("fixture json")
}

pub fn rgb(hex: &str) -> (u8, u8, u8) {
    let v = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0);
    ((v >> 16) as u8, (v >> 8) as u8, v as u8)
}

pub fn report(line: &str) {
    let path = std::env::var("BENCH_OUT").expect("BENCH_OUT");
    let mut file = std::fs::OpenOptions::new().create(true).append(true).open(path).expect("out");
    writeln!(file, "{line}").expect("write");
}

fn unix_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

#[derive(PartialEq, Clone, Copy)]
pub enum Phase {
    Waiting,
    Idle,
    Scrolling,
    Settling,
    Done,
}

/// The phase machine. The host calls `frame` once for every frame it presents
/// and `tick` while idle; both return the new scroll offset when it changes.
pub struct Driver {
    pub phase: Phase,
    since: Instant,
    previous: Instant,
    intervals: Vec<f64>,
    range: f64,
}

impl Driver {
    pub fn new(count: usize) -> Self {
        let now = Instant::now();
        Driver { phase: Phase::Waiting, since: now, previous: now, intervals: Vec::new(), range: (count as f64) * f64::from(ROW) - f64::from(HEIGHT) }
    }

    fn enter(&mut self, phase: Phase) {
        self.phase = phase;
        self.since = Instant::now();
    }

    pub fn frame(&mut self) -> Option<f32> {
        let now = Instant::now();
        match self.phase {
            Phase::Waiting => {
                report(&format!("first_frame {}", unix_ms()));
                self.enter(Phase::Idle);
                None
            }
            Phase::Scrolling => {
                self.intervals.push(now.duration_since(self.previous).as_secs_f64() * 1000.0);
                self.previous = now;
                let elapsed = now.duration_since(self.since).as_secs_f64();
                if elapsed >= scroll_s() {
                    report(&format!("scroll_end {}", unix_ms()));
                    let list: Vec<String> = self.intervals.iter().map(|v| format!("{v:.2}")).collect();
                    report(&format!("frames {}", list.join(",")));
                    self.enter(Phase::Settling);
                    None
                } else {
                    Some(((elapsed * SPEED) % self.range) as f32)
                }
            }
            _ => None,
        }
    }

    /// Returns true when the process should exit.
    pub fn tick(&mut self) -> bool {
        let elapsed = self.since.elapsed().as_secs_f64();
        match self.phase {
            Phase::Idle if elapsed >= IDLE_S => {
                report(&format!("scroll_start {}", unix_ms()));
                self.previous = Instant::now();
                self.enter(Phase::Scrolling);
                false
            }
            Phase::Settling if elapsed >= IDLE_S => {
                report(&format!("done {}", unix_ms()));
                self.enter(Phase::Done);
                true
            }
            _ => false,
        }
    }
}
