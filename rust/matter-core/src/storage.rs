//! String key-value store. Replaces AsyncStorage with an in-memory map or one JSON object file.

use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// Object-safe string map. Callers share `Arc<dyn KeyValueStore>`.
pub trait KeyValueStore: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError>;
    fn set(&self, key: &str, value: &str) -> Result<(), StorageError>;
    fn remove(&self, key: &str) -> Result<(), StorageError>;
    fn multi_remove(&self, keys: &[&str]) -> Result<(), StorageError>;
}

/// In-memory `KeyValueStore`. A poisoned lock is recovered, not returned as an error.
#[derive(Clone, Default)]
pub struct MemoryStore {
    values: Arc<Mutex<HashMap<String, String>>>,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl KeyValueStore for MemoryStore {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        Ok(self
            .values
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .get(key)
            .cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        self.values
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .insert(key.to_string(), value.to_string());
        Ok(())
    }

    fn remove(&self, key: &str) -> Result<(), StorageError> {
        self.values
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .remove(key);
        Ok(())
    }

    fn multi_remove(&self, keys: &[&str]) -> Result<(), StorageError> {
        let mut values = self.values.lock().unwrap_or_else(|err| err.into_inner());
        for key in keys {
            values.remove(*key);
        }
        Ok(())
    }
}

/// One JSON object file. Values are opaque strings. Loaded on first use.
/// Corrupt JSON, non-object JSON, and non-string values return [`StorageError::Message`]
/// and are not overwritten.
pub struct FileJsonStore {
    path: PathBuf,
    values: Mutex<Option<HashMap<String, String>>>,
}

impl FileJsonStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            values: Mutex::new(None),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<HashMap<String, String>>> {
        self.values.lock().unwrap_or_else(|err| err.into_inner())
    }

    fn mutate(
        &self,
        change: impl FnOnce(&mut HashMap<String, String>),
    ) -> Result<(), StorageError> {
        let mut guard = self.lock();
        let mut map = match guard.as_ref() {
            Some(map) => map.clone(),
            None => read_map(&self.path)?,
        };
        change(&mut map);
        persist_map(&self.path, &map)?;
        *guard = Some(map);
        Ok(())
    }
}

impl KeyValueStore for FileJsonStore {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        let mut guard = self.lock();
        if guard.is_none() {
            // Leave the cache empty when the file is unreadable so a later write cannot replace it.
            let loaded = read_map(&self.path)?;
            *guard = Some(loaded);
        }
        Ok(guard.as_ref().and_then(|map| map.get(key).cloned()))
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        self.mutate(|map| {
            map.insert(key.to_string(), value.to_string());
        })
    }

    fn remove(&self, key: &str) -> Result<(), StorageError> {
        self.mutate(|map| {
            map.remove(key);
        })
    }

    fn multi_remove(&self, keys: &[&str]) -> Result<(), StorageError> {
        self.mutate(|map| {
            for key in keys {
                map.remove(*key);
            }
        })
    }
}

fn read_map(path: &Path) -> Result<HashMap<String, String>, StorageError> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|err| StorageError::Message(format!("corrupt storage file: {err}"))),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(HashMap::new()),
        Err(err) => Err(err.into()),
    }
}

fn persist_map(path: &Path, values: &HashMap<String, String>) -> Result<(), StorageError> {
    let bytes = serde_json::to_vec(values)
        .map_err(|err| StorageError::Message(format!("corrupt storage file: {err}")))?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let tmp = tmp_sibling(path);
    let result = (|| -> Result<(), StorageError> {
        {
            let mut file = File::create(&tmp)?;
            file.write_all(&bytes)?;
            file.flush()?;
            // Rename is atomic only after the temp file's bytes are durable.
            file.sync_all()?;
        }
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn tmp_sibling(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".tmp");
    PathBuf::from(name)
}

#[cfg(test)]
mod tests {
    use super::{FileJsonStore, KeyValueStore, MemoryStore, StorageError};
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
                .join(format!("matter-storage-{}-{nanos}-{n}", std::process::id()));
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn file_store_roundtrip_and_missing_key() {
        let dir = TempDir::new();
        let path = dir.path.join("nested").join("kv.json");
        let store = FileJsonStore::new(path.clone());
        assert_eq!(store.get("missing").unwrap(), None);
        assert!(!path.exists());
        store.set("token", "abc").unwrap();
        store.set("authSession", "{\"token\":\"abc\"}").unwrap();
        store.set("pushToken", "push").unwrap();
        store.remove("pushToken").unwrap();
        store.multi_remove(&["token", "absent"]).unwrap();
        drop(store);

        let reopened = FileJsonStore::new(path.clone());
        assert_eq!(reopened.get("missing").unwrap(), None);
        assert_eq!(reopened.get("token").unwrap(), None);
        assert_eq!(reopened.get("pushToken").unwrap(), None);
        assert_eq!(
            reopened.get("authSession").unwrap().as_deref(),
            Some("{\"token\":\"abc\"}")
        );
        let raw = std::fs::read(&path).unwrap();
        let parsed: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        assert_eq!(
            parsed.get("authSession").and_then(|value| value.as_str()),
            Some("{\"token\":\"abc\"}")
        );
    }

    #[test]
    fn corrupt_or_non_object_json_is_left_unchanged() {
        let samples: [&[u8]; 3] = [b"{not json", b"[1]", b"{\"a\":1}"];
        for (index, original) in samples.into_iter().enumerate() {
            let dir = TempDir::new();
            let path = dir.path.join(format!("kv-{index}.json"));
            std::fs::write(&path, original).unwrap();
            let store = FileJsonStore::new(path.clone());
            assert!(matches!(store.get("a"), Err(StorageError::Message(_))));
            assert_eq!(std::fs::read(&path).unwrap(), original);
            assert!(matches!(store.set("a", "b"), Err(StorageError::Message(_))));
            assert_eq!(std::fs::read(&path).unwrap(), original);
        }
    }

    #[test]
    fn memory_multi_remove_keeps_unlisted_keys() {
        let store = MemoryStore::new();
        assert_eq!(store.get("nope").unwrap(), None);
        store.set("a", "1").unwrap();
        store.set("b", "2").unwrap();
        store.set("c", "3").unwrap();
        store.multi_remove(&["b", "missing"]).unwrap();
        assert_eq!(store.get("a").unwrap().as_deref(), Some("1"));
        assert_eq!(store.get("b").unwrap(), None);
        assert_eq!(store.get("c").unwrap().as_deref(), Some("3"));
    }
}
