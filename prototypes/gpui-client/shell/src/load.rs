//! How busy the computer is: its memory and its processor. Read on this computer and kept there.

use sysinfo::System;
#[cfg(not(windows))]
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate};

const MIB: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Load {
    /// In bytes.
    pub memory: u64,
    pub memory_free: u64,
    /// What this program takes of it.
    pub own_memory: u64,
    /// Percent of all processors that this program took since the last reading.
    pub own_processor: f32,
    /// Percent of all processors since the last reading.
    pub processor: f32,
}

#[derive(Debug)]
pub struct Meter {
    system: System,
    #[cfg(not(windows))]
    own: Pid,
    #[cfg(not(windows))]
    read: bool,
    #[cfg(windows)]
    used: Option<win_cred_local::usage::Usage>,
    #[cfg(unix)]
    worked: Option<(std::time::Instant, std::time::Duration)>,
}

impl Default for Meter {
    fn default() -> Self {
        Self {
            system: System::new(),
            #[cfg(not(windows))]
            own: Pid::from_u32(std::process::id()),
            #[cfg(not(windows))]
            read: false,
            #[cfg(windows)]
            used: None,
            #[cfg(unix)]
            worked: None,
        }
    }
}

impl Meter {
    /// `None`: the system does not say. The processor is measured from one reading to the next, so
    /// the first one has nothing about it.
    pub fn read(&mut self) -> Option<Load> {
        self.system.refresh_memory();
        let (own_memory, own_processor, processor) = self.used()?;
        let load = Load {
            memory: self.system.total_memory(),
            memory_free: self.free(),
            own_memory,
            own_processor,
            processor,
        };
        (load.memory > 0 && load.memory_free > 0).then_some(load)
    }

    /// What programs can still get.
    fn free(&self) -> u64 {
        if cfg!(target_os = "macos") {
            // `available_memory` takes the compressed memory off what is free, though it is in use
            // already: on a full Mac of 8 GB it says nothing is left.
            let used = self.system.used_memory();
            return self.system.total_memory().saturating_sub(used);
        }
        self.system.available_memory()
    }

    /// The memory of this program, and what it and everything together took of the processors.
    #[cfg(windows)]
    fn used(&mut self) -> Option<(u64, f32, f32)> {
        let now = win_cred_local::usage::read()?;
        let before = self.used.replace(now).unwrap_or(now);
        let all = now.all.saturating_sub(before.all);
        let of_all = |part: u64| part.min(all) as f32 * 100. / all.max(1) as f32;
        let idle = now.idle.saturating_sub(before.idle);
        let own = now.own.saturating_sub(before.own);
        Some((now.memory, of_all(own), of_all(all.saturating_sub(idle))))
    }

    #[cfg(not(windows))]
    fn used(&mut self) -> Option<(u64, f32, f32)> {
        self.system.refresh_cpu_usage();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[self.own]),
            ProcessRefreshKind::new().with_memory().with_cpu(),
        );
        let own_processor = self.own_processor();
        let own = self.system.process(self.own);
        let (processor, own_processor) = if std::mem::replace(&mut self.read, true) {
            // The system counts each processor as a hundred percent.
            let all = self.system.cpus().len().max(1) as f32;
            (self.system.global_cpu_usage(), own_processor / all)
        } else {
            (0., 0.)
        };
        Some((own.map_or(0, |p| p.memory()), own_processor, processor))
    }

    /// `sysinfo` works this out only when it reads every program there is.
    #[cfg(unix)]
    fn own_processor(&mut self) -> f32 {
        use rustix::time::{ClockId, clock_gettime};
        let now = std::time::Instant::now();
        let worked = clock_gettime(ClockId::ProcessCPUTime);
        let worked = worked.try_into().unwrap_or_default();
        let Some((then, before)) = self.worked.replace((now, worked)) else {
            return 0.;
        };
        let took = (now - then).as_secs_f32().max(0.001);
        worked.saturating_sub(before).as_secs_f32() * 100. / took
    }
}

/// What the computer is short of. It takes two readings in a row to say so of the processor, and
/// more room than was missing to take anything back, so that nothing goes on and off.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Strain {
    pub memory: bool,
    pub processor: bool,
    /// The last reading would have changed the answer about the processor.
    turning: bool,
}

impl Strain {
    #[must_use]
    pub fn after(self, load: &Load) -> Self {
        let short = (load.memory / 12).clamp(400 * MIB, 1024 * MIB);
        let memory = load.memory_free < if self.memory { 2 * short } else { short };
        let busy = load.processor >= if self.processor { 60. } else { 90. };
        let turns = busy != self.processor;
        Self {
            memory,
            processor: self.processor != (turns && self.turning),
            turning: turns && !self.turning,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn load(free: u64, processor: f32) -> Load {
        Load {
            memory: 4096 * MIB,
            memory_free: free * MIB,
            own_memory: 0,
            own_processor: 0.,
            processor,
        }
    }

    #[test]
    fn a_short_peak_changes_nothing() {
        let after = |loads: &[f32]| {
            let start = Strain::default();
            let end = loads.iter().fold(start, |s, p| s.after(&load(3000, *p)));
            end.processor
        };
        assert!(!after(&[95.]));
        assert!(!after(&[95., 20., 95.]));
        assert!(after(&[95., 95.]));
        assert!(after(&[95., 95., 20.]));
        assert!(after(&[95., 95., 70., 70., 70.]), "still busy");
        assert!(after(&[95., 95., 20., 70., 20.]));
        assert!(!after(&[95., 95., 20., 20.]));
    }

    #[test]
    fn memory_has_to_come_back_for_good() {
        let mut strain = Strain::default().after(&load(500, 0.));
        assert!(!strain.memory);
        for (free, short) in [
            (399, true),
            (500, true),
            (790, true),
            (810, false),
            (500, false),
        ] {
            strain = strain.after(&load(free, 0.));
            assert_eq!(strain.memory, short, "{free}");
        }
    }

    #[test]
    fn this_computer_can_be_read() {
        let mut meter = Meter::default();
        let first = meter.read().expect("a reading");
        assert_eq!(first.processor, 0.);
        assert!(first.memory_free > 0 && first.memory_free <= first.memory);
        assert!(first.own_memory > 0 && first.own_memory < first.memory);
        // Work, for longer than the system takes between two looks at a program.
        let until = std::time::Instant::now() + 2 * sysinfo::MINIMUM_CPU_UPDATE_INTERVAL;
        while std::time::Instant::now() < until {
            std::hint::spin_loop();
        }
        let then = meter.read().expect("another");
        assert!(
            then.own_processor > 0. && then.own_processor <= 100.,
            "{then:?}"
        );
        assert!((0. ..=100.).contains(&then.processor), "{then:?}");
    }
}
