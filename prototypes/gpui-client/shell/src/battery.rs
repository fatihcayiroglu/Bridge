//! Whether the computer runs on its battery.

/// `None`: the system does not say. A computer without a battery is not on one.
pub fn on_battery() -> Option<bool> {
    system()
}

/// How full it is, in percent. `None`: there is none, or the system does not say.
pub fn charge() -> Option<u8> {
    left().filter(|percent| *percent <= 100)
}

#[cfg(all(unix, not(target_os = "macos")))]
fn left() -> Option<u8> {
    let supplies = std::fs::read_dir("/sys/class/power_supply").ok()?;
    supplies.flatten().find_map(|supply| {
        let read = |name: &str| std::fs::read_to_string(supply.path().join(name));
        let own = read("type").ok()?.trim() == "Battery"
            && read("scope").map_or(true, |scope| scope.trim() != "Device");
        own.then(|| read("capacity").ok()?.trim().parse().ok())
            .flatten()
    })
}

#[cfg(target_os = "macos")]
fn left() -> Option<u8> {
    let said = std::process::Command::new("/usr/bin/pmset")
        .args(["-g", "batt"])
        .output()
        .ok()?;
    percent(&String::from_utf8_lossy(&said.stdout))
}

/// The number before the first percent sign.
#[cfg(any(test, target_os = "macos"))]
fn percent(said: &str) -> Option<u8> {
    let before = said.split_once('%')?.0;
    let start = before.rfind(|c: char| !c.is_ascii_digit()).map_or(0, |i| i + 1);
    before[start..].parse().ok()
}

#[cfg(windows)]
fn left() -> Option<u8> {
    use windows::System::Power::{BatteryStatus, PowerManager};
    if PowerManager::BatteryStatus().ok()? == BatteryStatus::NotPresent {
        return None;
    }
    PowerManager::RemainingChargePercent()
        .ok()?
        .try_into()
        .ok()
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
        let _ = (on_battery(), charge());
        let mac = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t83%; discharging";
        assert_eq!(percent(mac), Some(83));
        assert_eq!(percent("Now drawing from 'AC Power'"), None);
    }
}
