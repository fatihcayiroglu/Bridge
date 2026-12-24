//! Whether the computer runs on its battery.

/// `None`: the system does not say. A computer without a battery is not on one.
pub fn on_battery() -> Option<bool> {
    system()
}

#[cfg(all(unix, not(target_os = "macos")))]
fn system() -> Option<bool> {
    let supplies = std::fs::read_dir("/sys/class/power_supply").ok()?;
    let supplies = supplies.flatten().map(|supply| {
        let read = |name: &str| {
            let text = std::fs::read_to_string(supply.path().join(name));
            text.unwrap_or_default().trim().to_string()
        };
        // The battery of a mouse says "Device".
        (read("type"), read("scope"), read("status"))
    });
    Some(drains(supplies))
}

#[cfg(any(test, all(unix, not(target_os = "macos"))))]
fn drains(supplies: impl Iterator<Item = (String, String, String)>) -> bool {
    let own = supplies.filter(|(kind, scope, _)| kind == "Battery" && scope != "Device");
    own.into_iter().any(|(.., status)| status == "Discharging")
}

#[cfg(target_os = "macos")]
fn system() -> Option<bool> {
    let said = std::process::Command::new("/usr/bin/pmset")
        .args(["-g", "batt"])
        .output()
        .ok()?;
    let said = String::from_utf8_lossy(&said.stdout).into_owned();
    said.lines().next().map(|l| l.contains("Battery Power"))
}

#[cfg(windows)]
fn system() -> Option<bool> {
    use windows::System::Power::{PowerManager, PowerSupplyStatus};
    let status = PowerManager::PowerSupplyStatus().ok()?;
    Some(status == PowerSupplyStatus::NotPresent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_battery_of_the_computer_counts() {
        let on = |list: &[(&str, &str, &str)]| {
            let list = list.iter();
            drains(list.map(|(a, b, c)| (a.to_string(), b.to_string(), c.to_string())))
        };
        assert!(!on(&[]));
        assert!(!on(&[("Mains", "", "")]));
        assert!(!on(&[("Battery", "Device", "Discharging")]));
        assert!(!on(&[("Mains", "", ""), ("Battery", "", "Charging")]));
        assert!(on(&[
            ("Mains", "", ""),
            ("Battery", "System", "Discharging")
        ]));
    }

    #[test]
    fn the_system_can_be_asked() {
        let _ = on_battery();
    }
}
