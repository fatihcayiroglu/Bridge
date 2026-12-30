//! How warm the computer is, in the words of the system.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Heat {
    Usual,
    /// Warm: what can wait should wait.
    Fair,
    /// The system slows the computer down.
    Serious,
    Critical,
}

/// `None`: the system does not say.
pub fn heat() -> Option<Heat> {
    system()
}

#[cfg(target_os = "macos")]
fn system() -> Option<Heat> {
    use objc2_foundation::{NSProcessInfo, NSProcessInfoThermalState as State};
    match NSProcessInfo::processInfo().thermalState() {
        State::Nominal => Some(Heat::Usual),
        State::Fair => Some(Heat::Fair),
        State::Serious => Some(Heat::Serious),
        State::Critical => Some(Heat::Critical),
        _ => None,
    }
}

// Temperatures alone do not say what is too warm for this computer.
#[cfg(not(target_os = "macos"))]
fn system() -> Option<Heat> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_a_mac_says_it() {
        assert_eq!(super::heat().is_some(), cfg!(target_os = "macos"));
    }
}
