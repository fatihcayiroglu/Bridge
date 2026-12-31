//! Memory of the graphics card that this program holds, and how long the card worked for it, where the system tells
//! it as text.

/// In bytes. `None`: the system does not say.
#[cfg(target_os = "linux")]
pub fn own_memory() -> Option<u64> {
    let files = std::fs::read_dir("/proc/self/fdinfo").ok()?;
    let texts = files
        .flatten()
        .filter_map(|file| std::fs::read_to_string(file.path()).ok());
    held(texts)
}

#[cfg(not(target_os = "linux"))]
pub fn own_memory() -> Option<u64> {
    None
}

/// How long, in nanoseconds since this program began, the busiest engine of the graphics card (drawing, copying,
/// video) worked for it; two readings apart say how busy the card was for it in between. `None`: the system does
/// not say.
#[cfg(target_os = "linux")]
pub fn own_engine_time() -> Option<u64> {
    let files = std::fs::read_dir("/proc/self/fdinfo").ok()?;
    let texts = files
        .flatten()
        .filter_map(|file| std::fs::read_to_string(file.path()).ok());
    engine_time(texts)
}

#[cfg(not(target_os = "linux"))]
pub fn own_engine_time() -> Option<u64> {
    None
}

/// The `drm-engine-…` lines: each engine's time for each client, once however many files a client has, added up
/// over the clients; the engine that worked longest stands for the card.
#[cfg(any(test, target_os = "linux"))]
fn engine_time(files: impl Iterator<Item = String>) -> Option<u64> {
    let mut each = std::collections::HashMap::<(String, String), u64>::new();
    for text in files {
        let lines = || text.lines().filter_map(|line| line.split_once(':'));
        let Some((_, client)) = lines().find(|(key, _)| *key == "drm-client-id") else {
            continue;
        };
        for (key, value) in lines() {
            let Some(engine) = key.strip_prefix("drm-engine-") else {
                continue;
            };
            // `drm-engine-capacity-…` says how many there are, not how long they worked.
            if engine.starts_with("capacity-") {
                continue;
            }
            let mut words = value.split_whitespace();
            let (Some(count), Some("ns")) = (words.next(), words.next()) else {
                continue;
            };
            let Ok(ns) = count.parse::<u64>() else {
                continue;
            };
            let known = each
                .entry((client.trim().into(), engine.into()))
                .or_default();
            *known = ns.max(*known);
        }
    }
    let mut engines = std::collections::HashMap::<String, u64>::new();
    for ((_, engine), ns) in each {
        *engines.entry(engine).or_default() += ns;
    }
    engines.into_values().max()
}

/// The `drm-…` lines of the kernel (`Documentation/gpu/drm-usage-stats.rst`). One client can have
/// several files; only what lies on the card counts.
#[cfg(any(test, target_os = "linux"))]
fn held(files: impl Iterator<Item = String>) -> Option<u64> {
    let mut clients = std::collections::HashMap::<String, u64>::new();
    for text in files {
        let lines = || text.lines().filter_map(|line| line.split_once(':'));
        let Some((_, client)) = lines().find(|(key, _)| *key == "drm-client-id") else {
            continue;
        };
        let on_card = |key: &str| {
            let kind = ["drm-resident-", "drm-memory-"]
                .iter()
                .find_map(|kind| key.strip_prefix(kind));
            kind.is_some_and(|place| place.starts_with("vram") || place.starts_with("local"))
        };
        let sizes = lines().filter(|(key, _)| on_card(key));
        // Drivers write the same amount under an old and a new name.
        if let Some(size) = sizes.filter_map(|(_, value)| bytes(value)).max() {
            let known = clients.entry(client.trim().into()).or_default();
            *known = size.max(*known);
        }
    }
    (!clients.is_empty()).then(|| clients.values().sum())
}

#[cfg(any(test, target_os = "linux"))]
fn bytes(value: &str) -> Option<u64> {
    let mut words = value.split_whitespace();
    let count: u64 = words.next()?.parse().ok()?;
    let unit = match words.next() {
        None => 1,
        Some("KiB") => 1 << 10,
        Some("MiB") => 1 << 20,
        Some(_) => return None,
    };
    count.checked_mul(unit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_client_counts_once_however_many_files_it_has() {
        let amd = "pos:\t0\ndrm-driver:\tamdgpu\ndrm-client-id:\t7\n\
                   drm-memory-vram:\t2048 KiB\ndrm-resident-vram:\t2048 KiB\ndrm-memory-gtt:\t99 KiB\n";
        let intel =
            "drm-client-id:\t9\ndrm-resident-local0:\t1 MiB\ndrm-resident-system0:\t5 MiB\n";
        let files = [amd, amd, intel, "pos:\t0\n"].map(String::from);
        assert_eq!(held(files.into_iter()), Some(3 << 20));
    }

    #[test]
    fn the_busiest_engine_stands_for_the_card_and_a_client_counts_once() {
        let amd = "drm-client-id:\t7\ndrm-engine-gfx:\t5000 ns\ndrm-engine-dec:\t300 ns\n";
        let amd_again = "drm-client-id:\t7\ndrm-engine-gfx:\t5000 ns\n";
        let intel = "drm-client-id:\t9\ndrm-engine-render:\t700 ns\ndrm-engine-capacity-render:\t2\n\
                     drm-engine-video:\t9000 ns\n";
        let other = "drm-client-id:\t11\ndrm-engine-gfx:\t1000 ns\n";
        let files = [amd, amd_again, intel, other, "pos:\t0\n"].map(String::from);
        // gfx: 5000 + 1000; video: 9000.
        assert_eq!(engine_time(files.into_iter()), Some(9000));
        let files = [
            "drm-client-id:\t1\ndrm-engine-gfx:\tlots\n",
            "drm-engine-gfx:\t5 ns\n",
        ];
        assert_eq!(engine_time(files.map(String::from).into_iter()), None);
        let _ = own_engine_time();
    }

    #[test]
    fn a_driver_that_says_nothing_is_not_taken_for_none_used() {
        let files = ["pos:\t0\n", "drm-client-id:\t7\ndrm-memory-gtt:\t99 KiB\n"];
        assert_eq!(held(files.map(String::from).into_iter()), None);
        let _ = own_memory();
    }
}
