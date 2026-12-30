//! Who writes and reads the pictures (D15-05-10): what the person chose, among Bridge deciding, the
//! graphics chip, and the processor.
//!
//! - **Automatic**: the chip when there is one, everybody in the room can show what it writes, and
//!   it was not measured slower than the processor here (`Speeds`); otherwise the processor.
//! - **Chip**: the chip whenever there is one and everybody can show what it writes, even where the
//!   processor was measured faster. Where there is none, the processor: the choice cannot be kept.
//! - **Processor**: never the chip. This client then says it reads only VP8, so that the others
//!   send that; it holds from the next call, since what one reads is said when one joins.

use std::sync::atomic::{AtomicU8, Ordering};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub enum Processing {
    #[default]
    Automatic,
    Chip,
    Processor,
}

static CHOSEN: AtomicU8 = AtomicU8::new(0);

impl Processing {
    pub const ALL: [Processing; 3] = [
        Processing::Automatic,
        Processing::Chip,
        Processing::Processor,
    ];

    /// How it is kept in the settings file.
    pub fn key(self) -> &'static str {
        match self {
            Processing::Automatic => "auto",
            Processing::Chip => "chip",
            Processing::Processor => "processor",
        }
    }

    /// What was kept; anything else is Automatic.
    pub fn from_key(key: &str) -> Self {
        Processing::ALL
            .into_iter()
            .find(|one| one.key() == key)
            .unwrap_or_default()
    }

    /// What this computer does now.
    pub fn chosen() -> Self {
        match CHOSEN.load(Ordering::Relaxed) {
            1 => Processing::Chip,
            2 => Processing::Processor,
            _ => Processing::Automatic,
        }
    }

    /// Holds for what is sent from now on; for what is read, from the next call.
    pub fn choose(self) {
        let n = match self {
            Processing::Automatic => 0,
            Processing::Chip => 1,
            Processing::Processor => 2,
        };
        CHOSEN.store(n, Ordering::Relaxed);
    }

    /// Whether the chip is used, where there is one and everybody can show what it writes.
    /// `processor_faster`: it was measured faster here than the chip.
    pub fn uses_chip(self, processor_faster: bool) -> bool {
        match self {
            Processing::Automatic => !processor_faster,
            Processing::Chip => true,
            Processing::Processor => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_and_reads_back_every_choice_and_takes_nothing_else() {
        for one in Processing::ALL {
            assert_eq!(Processing::from_key(one.key()), one);
        }
        assert_eq!(Processing::from_key("gpu"), Processing::Automatic);
        assert_eq!(Processing::from_key(""), Processing::Automatic);
    }

    #[test]
    fn the_chip_is_used_as_chosen() {
        assert!(Processing::Automatic.uses_chip(false));
        assert!(!Processing::Automatic.uses_chip(true));
        assert!(Processing::Chip.uses_chip(true));
        assert!(!Processing::Processor.uses_chip(false));
    }

    #[test]
    fn what_is_chosen_is_what_is_used() {
        let before = Processing::chosen();
        for one in Processing::ALL {
            one.choose();
            assert_eq!(Processing::chosen(), one);
        }
        before.choose();
    }
}
