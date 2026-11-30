//! Proof-photo copies outside disposable cache. Port of `src/services/photoStorage.js`.

use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

/// Same-millisecond calls must not share a destination. No `rand` crate.
static PHOTO_SUFFIX: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersistedPhoto {
    pub uri: String,
}

/// Copies `source` into `{documents_dir}/delivery-photos/{unix_millis}-{8 hex chars}.jpg`.
/// Creates the directory. `source` and `documents_dir` are filesystem paths.
/// Returned `uri` is `file://` + the absolute destination path (forward slashes).
pub fn persist_proof_photo(documents_dir: &Path, source: &Path) -> io::Result<PersistedPhoto> {
    let directory = documents_dir.join("delivery-photos");
    std::fs::create_dir_all(&directory)?;
    let suffix = PHOTO_SUFFIX.fetch_add(1, Ordering::Relaxed) as u32;
    let millis = crate::domain::unix_ms_now();
    let destination = directory.join(format!("{millis}-{suffix:08x}.jpg"));
    let uri = file_uri(&destination)?;
    std::fs::copy(source, &destination)?;
    Ok(PersistedPhoto { uri })
}

/// Strips a leading `file://`. Empty uri is a no-op. Missing files are ignored.
/// Other errors are ignored (idempotent).
pub fn delete_photo_file(uri: &str) {
    if uri.is_empty() {
        return;
    }
    let path = uri.strip_prefix("file://").unwrap_or(uri);
    if path.is_empty() {
        return;
    }
    let _ = std::fs::remove_file(path);
}

fn file_uri(path: &Path) -> io::Result<String> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut text = absolute.to_string_lossy().into_owned();
    if std::path::MAIN_SEPARATOR == '\\' {
        text = text.replace('\\', "/");
    }
    Ok(format!("file://{text}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir()
                .join(format!("matter-photo-{}-{nanos}-{n}", std::process::id()));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn is_proof_name(name: &str) -> bool {
        let Some((millis, rest)) = name.rsplit_once('-') else {
            return false;
        };
        let Some(hex) = rest.strip_suffix(".jpg") else {
            return false;
        };
        let digits = millis.strip_prefix('-').unwrap_or(millis);
        !digits.is_empty()
            && digits.chars().all(|ch| ch.is_ascii_digit())
            && hex.len() == 8
            && hex.chars().all(|ch| ch.is_ascii_hexdigit())
    }

    #[test]
    fn persist_copies_bytes_into_delivery_photos() {
        let dir = TempDir::new();
        let docs = dir.path.join("documents");
        let source = dir.path.join("proof.jpg");
        let payload = b"\0\xffjpeg-bytes";
        std::fs::write(&source, payload).unwrap();
        let photo = persist_proof_photo(&docs, &source).unwrap();
        assert!(photo.uri.starts_with("file://"));
        assert!(photo.uri.ends_with(".jpg"));
        assert!(photo.uri.contains("/delivery-photos/"));
        let path = photo.uri.strip_prefix("file://").unwrap();
        assert_eq!(std::fs::read(path).unwrap(), payload);
        let name = std::path::Path::new(path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(is_proof_name(&name));
        let mut jpg_count = 0;
        for entry in std::fs::read_dir(docs.join("delivery-photos")).unwrap() {
            let entry = entry.unwrap();
            if entry.file_name().to_string_lossy().ends_with(".jpg") {
                jpg_count += 1;
            }
        }
        assert_eq!(jpg_count, 1);
    }

    #[test]
    fn two_persists_produce_different_uris() {
        let dir = TempDir::new();
        let docs = dir.path.join("documents");
        let source = dir.path.join("proof.jpg");
        std::fs::write(&source, b"same-bytes").unwrap();
        let first = persist_proof_photo(&docs, &source).unwrap();
        let second = persist_proof_photo(&docs, &source).unwrap();
        assert_ne!(first.uri, second.uri);
        assert!(first.uri.ends_with(".jpg"));
        assert!(second.uri.ends_with(".jpg"));
    }

    #[test]
    fn delete_photo_file_removes_and_ignores_missing() {
        let dir = TempDir::new();
        let docs = dir.path.join("documents");
        let source = dir.path.join("proof.jpg");
        std::fs::write(&source, b"gone").unwrap();
        let photo = persist_proof_photo(&docs, &source).unwrap();
        let path = photo.uri.strip_prefix("file://").unwrap();
        assert!(std::path::Path::new(path).is_file());
        delete_photo_file(&photo.uri);
        assert!(!std::path::Path::new(path).exists());
        delete_photo_file(&photo.uri);
        delete_photo_file("file://nowhere/missing.jpg");
        delete_photo_file("");
    }
}
