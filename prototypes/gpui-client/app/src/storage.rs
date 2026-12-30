//! What Bridge keeps on this computer, and what of it nobody needs any more.

use std::{
    collections::HashSet,
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

/// A picture that was taken just now may not be in a look yet.
const SETTLED: Duration = Duration::from_secs(60);
/// The folder is Bridge's own and flat; this only ends a walk that somebody made endless.
const DEEPEST: usize = 8;

/// Files, and their bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Pile {
    pub files: usize,
    pub bytes: u64,
}

impl Pile {
    fn add(&mut self, bytes: u64) {
        self.files += 1;
        self.bytes += bytes;
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Storage {
    /// Drafts and what waits to be sent, encrypted.
    pub drafts: Pile,
    /// Pictures behind the window.
    pub pictures: Pile,
    /// Of those, copies that no look has.
    pub left: Pile,
    pub other: Pile,
}

/// The name of a picture that Bridge has put there itself.
fn picture_name(file: &Path) -> Option<&str> {
    let name = file.file_name()?.to_str()?.strip_suffix(".png")?;
    let own = name.len() == 16 && name.bytes().all(|b| b.is_ascii_hexdigit());
    own.then_some(name)
}

/// The looks as they are written down, those put aside among them: a picture that one of them
/// names stays. `None` when one cannot be read, for then nobody knows.
fn written_looks(dir: &Path) -> Option<String> {
    let mut all = String::new();
    for entry in fs::read_dir(dir).ok()? {
        let entry = entry.ok()?;
        let name = entry.file_name();
        if name.to_string_lossy().starts_with("appearance") {
            all += &String::from_utf8_lossy(&fs::read(entry.path()).ok()?);
        }
    }
    Some(all)
}

/// Copies in `dir` that neither `used` nor a written look has.
fn left_over(dir: &Path, used: &HashSet<String>) -> Vec<(PathBuf, u64)> {
    let (Some(written), Ok(entries)) = (written_looks(dir), fs::read_dir(dir.join("looks"))) else {
        return vec![];
    };
    let left = entries.filter_map(|entry| {
        let path = entry.ok()?.path();
        let name = picture_name(&path)?;
        let about = fs::symlink_metadata(&path).ok()?;
        let settled = about.modified().ok()?.elapsed().is_ok_and(|e| e >= SETTLED);
        let left = about.is_file() && settled && !used.contains(name) && !written.contains(name);
        left.then_some((path, about.len()))
    });
    left.collect()
}

fn walk(dir: &Path, depth: usize, found: &mut impl FnMut(&Path, u64)) {
    let Some(entries) = fs::read_dir(dir).ok().filter(|_| depth < DEEPEST) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        // Links are not followed.
        match fs::symlink_metadata(&path) {
            Ok(about) if about.is_dir() => walk(&path, depth + 1, found),
            Ok(about) if about.is_file() => found(&path, about.len()),
            _ => {}
        }
    }
}

/// `used`: the pictures of the looks that are open now.
pub fn measure(dir: &Path, used: &HashSet<String>) -> Storage {
    let mut storage = Storage::default();
    let looks = dir.join("looks");
    walk(dir, 0, &mut |path, bytes| {
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        let pile = if name.starts_with("drafts.sqlite") {
            &mut storage.drafts
        } else if path.parent() == Some(&looks) && picture_name(path).is_some() {
            &mut storage.pictures
        } else {
            &mut storage.other
        };
        pile.add(bytes);
    });
    for (_, bytes) in left_over(dir, used) {
        storage.left.add(bytes);
    }
    storage
}

/// Take away the copies that nobody needs.
pub fn clear(dir: &Path, used: &HashSet<String>) -> std::io::Result<()> {
    left_over(dir, used)
        .into_iter()
        .try_for_each(|(path, _)| fs::remove_file(path))
}

pub fn size(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{} KB", bytes >> 10),
        _ => format!("{} MB", crate::i18n::number(bytes as f64 / 1_048_576., 1)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEPT: &str = "00000000000000aa";
    const OPEN: &str = "00000000000000bb";
    const ASIDE: &str = "00000000000000cc";
    const LEFT: &str = "00000000000000dd";
    const FRESH: &str = "00000000000000ee";

    fn folder() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let looks = dir.path().join("looks");
        fs::create_dir(&looks).unwrap();
        let write = |name: &str, text: String| fs::write(dir.path().join(name), text).unwrap();
        write("drafts.sqlite", "x".repeat(100));
        write("drafts.sqlite-wal", "x".repeat(20));
        write("sound.json", "{}".into());
        write("appearance.json", format!(r#"{{"picture":"{KEPT}"}}"#));
        write(
            "appearance.broken.json",
            format!(r#"{{"picture":"{ASIDE}""#),
        );
        let old = std::time::SystemTime::now() - 2 * SETTLED;
        for (name, old) in [KEPT, OPEN, ASIDE, LEFT]
            .map(|name| (format!("{name}.png"), Some(old)))
            .into_iter()
            .chain([
                (format!("{FRESH}.png"), None),
                ("my holiday.png".into(), Some(old)),
            ])
        {
            let file = fs::File::create(looks.join(name)).unwrap();
            file.set_len(10).unwrap();
            if let Some(old) = old {
                file.set_modified(old).unwrap();
            }
        }
        dir
    }

    fn there(dir: &Path) -> Vec<String> {
        let entries = fs::read_dir(dir.join("looks")).unwrap();
        let mut names: Vec<_> = entries
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort_unstable();
        names
    }

    #[test]
    fn only_a_copy_that_no_look_has_is_taken_away() {
        let dir = folder();
        let used = HashSet::from([OPEN.to_string()]);
        let pile = |files, bytes| Pile { files, bytes };
        let before = measure(dir.path(), &used);
        assert_eq!(before.drafts, pile(2, 120));
        assert_eq!(before.pictures, pile(5, 50));
        assert_eq!(before.left, pile(1, 10));
        assert_eq!(before.other.files, 4);

        clear(dir.path(), &used).unwrap();
        let left = [KEPT, OPEN, ASIDE, FRESH].map(|name| format!("{name}.png"));
        let left: Vec<_> = left.into_iter().chain(["my holiday.png".into()]).collect();
        assert_eq!(there(dir.path()), left);
        let after = measure(dir.path(), &used);
        assert_eq!(after.left, Pile::default());
        assert_eq!(after.drafts, before.drafts);
    }

    #[test]
    fn looks_that_cannot_be_read_keep_every_picture() {
        let dir = folder();
        fs::create_dir(dir.path().join("appearance.good.json")).unwrap();
        assert_eq!(measure(dir.path(), &HashSet::new()).left, Pile::default());
        clear(dir.path(), &HashSet::new()).unwrap();
        assert_eq!(there(dir.path()).len(), 6);
    }

    #[cfg(unix)]
    #[test]
    fn links_lead_nowhere() {
        let (dir, elsewhere) = (folder(), tempfile::tempdir().unwrap());
        fs::write(elsewhere.path().join("big"), "x".repeat(5000)).unwrap();
        let before = measure(dir.path(), &HashSet::new());
        std::os::unix::fs::symlink(elsewhere.path(), dir.path().join("link")).unwrap();
        std::os::unix::fs::symlink(dir.path(), dir.path().join("looks/round")).unwrap();
        assert_eq!(measure(dir.path(), &HashSet::new()), before);
    }

    #[test]
    fn sizes_are_short() {
        assert_eq!(size(12), "12 B");
        assert_eq!(size(2048), "2 KB");
        assert_eq!(size(3 * 1_048_576 / 2), "1.5 MB");
    }
}
