//! How busy the computer is: its memory and its processor. Read on this computer and kept there.

use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

const MIB: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Load {
    /// In bytes.
    pub memory: u64,
    pub memory_free: u64,
    /// What this program takes of it.
    pub own_memory: u64,
    /// Percent of all processors since the last reading.
    pub processor: f32,
}

#[derive(Debug)]
pub struct Meter {
    system: System,
    own: Pid,
    read: bool,
}

impl Default for Meter {
    fn default() -> Self {
        Self {
            system: System::new(),
            own: Pid::from_u32(std::process::id()),
            read: false,
        }
    }
}

impl Meter {
    /// `None`: the system does not say. The processor is measured from one reading to the next, so
    /// the first one has nothing about it.
    pub fn read(&mut self) -> Option<Load> {
        self.system.refresh_memory();
        self.system.refresh_cpu_usage();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[self.own]),
            ProcessRefreshKind::new().with_memory(),
        );
        let processor = if std::mem::replace(&mut self.read, true) {
            self.system.global_cpu_usage()
        } else {
            0.
        };
        let load = Load {
            memory: self.system.total_memory(),
            memory_free: self.system.available_memory(),
            own_memory: self.system.process(self.own).map_or(0, |p| p.memory()),
            processor,
        };
        (load.memory > 0 && load.memory_free > 0).then_some(load)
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
        assert!(first.memory_free <= first.memory);
        assert!(first.own_memory > 0 && first.own_memory < first.memory);
        let then = meter.read().expect("another");
        assert!((0. ..=100.).contains(&then.processor), "{then:?}");
    }
}
