//! Offline delivery queue. Behavior matches `src/services/offlineSyncService.js`.
//!
//! `state` is the JS storage lock: hold it only around queue reads and writes,
//! never across HTTP. `processors` coalesces overlapping `process_sync_queue`
//! calls for one key. Wait on an in-flight processor without holding `state`.
//! Do not call `process_sync_queue` from item sync (same-thread reentry deadlocks).

use crate::api::{ApiClient, ApiError};
use crate::bag_id::{is_bag_code, to_bag_resource_id};
use crate::domain::{iso_now, unix_ms_now};
use crate::services::delivery::{upload_photo, PhotoInput};
use crate::storage::{KeyValueStore, StorageError};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

pub const SYNC_QUEUE_KEY: &str = "delivery_sync_queue";
pub const MAX_SYNC_RETRIES: u32 = 5;

const TOKEN_KEY: &str = "token";
const SESSION_CHANGED: &str = "Session changed. Please try again.";
const INVALID_QUEUE: &str = "Invalid offline queue. Saved actions have not been overwritten.";

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Api(#[from] crate::api::ApiError),
    #[error(transparent)]
    Storage(#[from] crate::storage::StorageError),
}

impl SyncError {
    /// Mirrors JS `error.retryable === false`.
    pub fn retryable(&self) -> bool {
        match self {
            SyncError::Message(message) => !is_non_retryable_message(message),
            SyncError::Api(err) => err.is_retryable(),
            SyncError::Storage(_) => true,
        }
    }
}

pub fn is_retryable_error(err: &ApiError) -> bool {
    err.is_retryable()
}

struct State {
    account: Option<String>,
    generation: u64,
    sequence: u64,
    processors: HashMap<String, Arc<Inflight>>,
}

struct Inflight {
    result: Mutex<Option<Result<Vec<Value>, SyncError>>>,
    cv: Condvar,
}

impl Inflight {
    fn new() -> Self {
        Self {
            result: Mutex::new(None),
            cv: Condvar::new(),
        }
    }

    fn wait(&self) -> Result<Vec<Value>, SyncError> {
        let mut guard = lock_mutex(&self.result);
        while guard.is_none() {
            guard = self.cv.wait(guard).unwrap_or_else(|err| err.into_inner());
        }
        match guard.as_ref() {
            Some(result) => clone_result(result),
            None => Err(SyncError::Message(
                "Sync processor ended without a result.".to_string(),
            )),
        }
    }

    fn finish(&self, result: Result<Vec<Value>, SyncError>) {
        let mut guard = lock_mutex(&self.result);
        *guard = Some(result);
        self.cv.notify_all();
    }
}

enum Attempt {
    Synced,
    Aborted,
}

pub struct OfflineSync {
    storage: Arc<dyn KeyValueStore>,
    api: Arc<ApiClient>,
    state: Mutex<State>,
}

impl OfflineSync {
    pub fn new(storage: Arc<dyn KeyValueStore>, api: Arc<ApiClient>) -> Self {
        Self {
            storage,
            api,
            state: Mutex::new(State {
                account: None,
                generation: 0,
                sequence: 0,
                processors: HashMap::new(),
            }),
        }
    }

    pub fn get_session_generation(&self) -> u64 {
        self.lock_state().generation
    }

    /// `None` or `""` clears the account. The same id waits for the queue lock and returns.
    /// A real change bumps the generation and does not migrate the previous queue.
    pub fn configure_account(&self, id: Option<&str>) -> Result<(), SyncError> {
        let next = normalize_account(id);
        let mut state = self.lock_state();
        if state.account == next {
            return Ok(());
        }
        state.account = next;
        state.generation = state.generation.wrapping_add(1);
        Ok(())
    }

    pub fn add_to_sync_queue(
        &self,
        delivery_id: &str,
        action: &str,
        data: &Value,
        expected_generation: Option<u64>,
    ) -> Result<Value, SyncError> {
        let expected = expected_generation.unwrap_or_else(|| self.get_session_generation());
        let normalized = normalize_action(action, data);
        let resource_id = resource_id_for(action, delivery_id, &normalized);
        let storage = Arc::clone(&self.storage);
        let mut state = self.lock_state();
        if state.generation != expected {
            return Err(SyncError::Message(SESSION_CHANGED.to_string()));
        }
        let key = queue_key(&state.account);
        let mut queue = read_queue(storage.as_ref(), &key)?;
        if let Some(index) = find_open(&queue, &resource_id, action) {
            let status = queue[index]
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let same_data = queue[index].get("data") == Some(&normalized);
            if status == "syncing" && same_data {
                return Ok(queue[index].clone());
            }
            if status != "syncing" {
                {
                    let obj = queue[index]
                        .as_object_mut()
                        .ok_or_else(|| SyncError::Message(INVALID_QUEUE.to_string()))?;
                    obj.insert("data".to_string(), normalized.clone());
                    obj.insert("status".to_string(), Value::String("pending".to_string()));
                    obj.insert("error".to_string(), Value::Null);
                    obj.insert("retryable".to_string(), Value::Bool(true));
                }
                let saved = queue[index].clone();
                write_queue(storage.as_ref(), &key, &queue)?;
                return Ok(saved);
            }
        }
        state.sequence = state.sequence.wrapping_add(1);
        let sequence = state.sequence;
        let millis = unix_ms_now();
        let item = json!({
            "id": format!("{resource_id}_{action}_{millis}_{sequence}"),
            "deliveryId": resource_id,
            "action": action,
            "data": normalized,
            "timestamp": iso_now(),
            "status": "pending",
            "retries": 0,
        });
        queue.push(item.clone());
        write_queue(storage.as_ref(), &key, &queue)?;
        Ok(item)
    }

    pub fn get_sync_queue(&self) -> Result<Vec<Value>, SyncError> {
        let storage = Arc::clone(&self.storage);
        let state = self.lock_state();
        let key = queue_key(&state.account);
        read_queue(storage.as_ref(), &key)
    }

    pub fn process_sync_queue(&self) -> Result<Vec<Value>, SyncError> {
        enum Slot {
            Run(Arc<Inflight>),
            Wait(Arc<Inflight>),
        }
        let (key, generation, slot) = {
            let mut state = self.lock_state();
            let key = queue_key(&state.account);
            let generation = state.generation;
            if let Some(existing) = state.processors.get(&key) {
                (key, generation, Slot::Wait(Arc::clone(existing)))
            } else {
                let created = Arc::new(Inflight::new());
                state.processors.insert(key.clone(), Arc::clone(&created));
                (key, generation, Slot::Run(created))
            }
        };
        match slot {
            Slot::Wait(inflight) => inflight.wait(),
            Slot::Run(inflight) => {
                let result = self.run_processor(&key, generation);
                inflight.finish(clone_result(&result));
                let mut state = self.lock_state();
                if state
                    .processors
                    .get(&key)
                    .map(|current| Arc::ptr_eq(current, &inflight))
                    .unwrap_or(false)
                {
                    state.processors.remove(&key);
                }
                result
            }
        }
    }

    pub fn get_sync_status(&self, delivery_id: &str) -> Result<(String, Vec<Value>), SyncError> {
        let items: Vec<Value> = self
            .get_sync_queue()?
            .into_iter()
            .filter(|item| item.get("deliveryId").and_then(Value::as_str) == Some(delivery_id))
            .collect();
        let status = ["failed", "syncing", "pending"]
            .into_iter()
            .find(|candidate| {
                items
                    .iter()
                    .any(|item| item.get("status").and_then(Value::as_str) == Some(*candidate))
            })
            .unwrap_or("synced");
        Ok((status.to_string(), items))
    }

    pub fn clear_synced_items(&self) -> Result<(), SyncError> {
        let storage = Arc::clone(&self.storage);
        let state = self.lock_state();
        let key = queue_key(&state.account);
        let queue = read_queue(storage.as_ref(), &key)?;
        let kept: Vec<Value> = queue
            .into_iter()
            .filter(|item| item.get("status").and_then(Value::as_str) != Some("synced"))
            .collect();
        write_queue(storage.as_ref(), &key, &kept)
    }

    pub fn clear_all(&self) -> Result<(), SyncError> {
        let storage = Arc::clone(&self.storage);
        let state = self.lock_state();
        let key = queue_key(&state.account);
        storage.remove(&key)?;
        Ok(())
    }

    fn run_processor(&self, key: &str, generation: u64) -> Result<Vec<Value>, SyncError> {
        let queue = self.read_queue_locked(key)?;
        for item in &queue {
            if self.get_session_generation() != generation {
                break;
            }
            if should_skip(item) {
                continue;
            }
            let _ = self.sync_item(item, key, generation);
        }
        self.read_queue_locked(key)
    }

    fn sync_item(&self, item: &Value, key: &str, generation: u64) -> Result<(), SyncError> {
        if self.get_session_generation() != generation {
            return Ok(());
        }
        let item_id = json_str(item, "id");
        self.update_sync_item_status(key, &item_id, "syncing", None, false, None)?;
        let action = json_str(item, "action");
        let delivery_id = json_str(item, "deliveryId");
        let data = item.get("data").cloned().unwrap_or(Value::Null);
        match self.attempt(&item_id, &action, &delivery_id, &data, key, generation) {
            Ok(Attempt::Aborted) => Ok(()),
            Ok(Attempt::Synced) => self.finish_success(key, &item_id),
            Err(err) => self.finish_failure(key, &item_id, err),
        }
    }

    fn attempt(
        &self,
        item_id: &str,
        action: &str,
        delivery_id: &str,
        data: &Value,
        key: &str,
        generation: u64,
    ) -> Result<Attempt, SyncError> {
        let token = self.read_token()?;
        if self.get_session_generation() != generation {
            return Ok(Attempt::Aborted);
        }
        match action {
            "completeDelivery" => {
                self.post(
                    &format!("/deliveries/{delivery_id}/complete"),
                    data,
                    token.as_deref(),
                )?;
                Ok(Attempt::Synced)
            }
            "completeDeliveryWithPhoto" => {
                self.complete_with_photo(item_id, delivery_id, data, key, generation, &token)
            }
            "updateStatus" => {
                self.put(
                    &format!("/deliveries/{delivery_id}/status"),
                    data,
                    token.as_deref(),
                )?;
                Ok(Attempt::Synced)
            }
            "returnBag" => {
                let raw_bag = data.get("bagId").and_then(Value::as_str).unwrap_or("");
                if !is_bag_code(raw_bag) {
                    return Err(SyncError::Message("Invalid bag id".to_string()));
                }
                let bag_id = to_bag_resource_id(raw_bag);
                let mut body = match data.as_object() {
                    Some(map) => map.clone(),
                    None => Map::new(),
                };
                body.insert("bagId".to_string(), Value::String(bag_id.clone()));
                self.patch(
                    &format!("/bags/{bag_id}/return"),
                    &Value::Object(body),
                    token.as_deref(),
                )?;
                Ok(Attempt::Synced)
            }
            "updateLocation" => {
                // JS interpolates the path with a template string, so a missing
                // driverId is the segment "undefined" and JSON null is "null".
                let driver_id = js_path_segment(data.get("driverId"));
                self.put(
                    &format!("/drivers/{driver_id}/location"),
                    data,
                    token.as_deref(),
                )?;
                Ok(Attempt::Synced)
            }
            other => Err(SyncError::Message(format!("Unknown sync action: {other}"))),
        }
    }

    fn complete_with_photo(
        &self,
        item_id: &str,
        delivery_id: &str,
        data: &Value,
        key: &str,
        generation: u64,
        token: &Option<String>,
    ) -> Result<Attempt, SyncError> {
        let photo_url = self.resolve_photo_url(data, token)?;
        if self.get_session_generation() != generation {
            return Ok(Attempt::Aborted);
        }
        if let Some(url) = photo_url.as_deref() {
            self.persist_photo_url(key, item_id, url)?;
        }
        let payload = completion_payload(data, photo_url.as_deref());
        self.post(
            &format!("/deliveries/{delivery_id}/complete"),
            &payload,
            token.as_deref(),
        )?;
        Ok(Attempt::Synced)
    }

    fn resolve_photo_url(
        &self,
        data: &Value,
        token: &Option<String>,
    ) -> Result<Option<String>, SyncError> {
        if let Some(url) = data
            .get("photoUrl")
            .and_then(Value::as_str)
            .filter(|url| !url.is_empty())
        {
            return Ok(Some(url.to_string()));
        }
        let Some(photo) = data.get("photo").filter(|value| js_truthy(value)) else {
            return Ok(None);
        };
        let input = PhotoInput::from_value(photo)?;
        let url = upload_photo(self.api.as_ref(), &input, Some(token.clone()))?;
        Ok(Some(url))
    }

    fn finish_success(&self, key: &str, item_id: &str) -> Result<(), SyncError> {
        if let Err(err) = self.update_sync_item_status(key, item_id, "synced", None, false, None) {
            let retryable = err.retryable();
            let message = err.to_string();
            self.update_sync_item_status(
                key,
                item_id,
                "failed",
                Some(&message),
                true,
                Some(retryable),
            )?;
            return Err(err);
        }
        Ok(())
    }

    fn finish_failure(&self, key: &str, item_id: &str, err: SyncError) -> Result<(), SyncError> {
        let retryable = err.retryable();
        let message = err.to_string();
        self.update_sync_item_status(
            key,
            item_id,
            "failed",
            Some(&message),
            true,
            Some(retryable),
        )?;
        Err(err)
    }

    fn update_sync_item_status(
        &self,
        key: &str,
        item_id: &str,
        status: &str,
        error: Option<&str>,
        increment_retry: bool,
        retryable: Option<bool>,
    ) -> Result<(), SyncError> {
        let storage = Arc::clone(&self.storage);
        let _state = self.lock_state();
        let mut queue = read_queue(storage.as_ref(), key)?;
        let Some(position) = queue
            .iter()
            .position(|item| json_str(item, "id") == item_id)
        else {
            return Ok(());
        };
        let Some(obj) = queue[position].as_object_mut() else {
            return Ok(());
        };
        obj.insert("status".to_string(), Value::String(status.to_string()));
        obj.insert(
            "error".to_string(),
            match error {
                Some(message) => Value::String(message.to_string()),
                None => Value::Null,
            },
        );
        if increment_retry {
            let current = obj.get("retries").and_then(Value::as_i64).unwrap_or(0);
            obj.insert("retries".to_string(), json!(current.saturating_add(1)));
        }
        if let Some(flag) = retryable {
            obj.insert("retryable".to_string(), Value::Bool(flag));
        }
        obj.insert("lastAttempt".to_string(), Value::String(iso_now()));
        write_queue(storage.as_ref(), key, &queue)
    }

    fn persist_photo_url(
        &self,
        key: &str,
        item_id: &str,
        photo_url: &str,
    ) -> Result<(), SyncError> {
        let storage = Arc::clone(&self.storage);
        let _state = self.lock_state();
        let mut queue = read_queue(storage.as_ref(), key)?;
        if let Some(item) = queue
            .iter_mut()
            .find(|item| json_str(item, "id") == item_id)
        {
            match item.get_mut("data") {
                Some(Value::Object(map)) => {
                    map.insert("photoUrl".to_string(), Value::String(photo_url.to_string()));
                }
                Some(_) | None => {
                    return Err(SyncError::Message(
                        "Cannot store photo URL on a non-object sync payload.".to_string(),
                    ));
                }
            }
        }
        write_queue(storage.as_ref(), key, &queue)
    }

    fn read_queue_locked(&self, key: &str) -> Result<Vec<Value>, SyncError> {
        let storage = Arc::clone(&self.storage);
        let _state = self.lock_state();
        read_queue(storage.as_ref(), key)
    }

    fn read_token(&self) -> Result<Option<String>, SyncError> {
        match self.storage.get(TOKEN_KEY)? {
            Some(token) if !token.is_empty() => Ok(Some(token)),
            _ => Ok(None),
        }
    }

    fn post(&self, path: &str, body: &Value, token: Option<&str>) -> Result<Value, SyncError> {
        match token {
            Some(token) => Ok(self.api.post_with_auth(path, body, Some(token))?),
            None => Ok(self.api.post(path, body)?),
        }
    }

    fn put(&self, path: &str, body: &Value, token: Option<&str>) -> Result<Value, SyncError> {
        match token {
            Some(token) => Ok(self.api.put_with_auth(path, body, Some(token))?),
            None => Ok(self.api.put(path, body)?),
        }
    }

    fn patch(&self, path: &str, body: &Value, token: Option<&str>) -> Result<Value, SyncError> {
        match token {
            Some(token) => Ok(self.api.patch_with_auth(path, body, Some(token))?),
            None => Ok(self.api.patch(path, body)?),
        }
    }

    fn lock_state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }
}

fn lock_mutex<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|err| err.into_inner())
}

fn normalize_account(id: Option<&str>) -> Option<String> {
    match id {
        Some(id) if !id.is_empty() => Some(id.to_string()),
        _ => None,
    }
}

fn queue_key(account: &Option<String>) -> String {
    match account {
        Some(account) => format!("{SYNC_QUEUE_KEY}:{account}"),
        None => SYNC_QUEUE_KEY.to_string(),
    }
}

fn normalize_action(action: &str, data: &Value) -> Value {
    if action == "returnBag" {
        normalize_return_bag(data)
    } else {
        data.clone()
    }
}

fn normalize_return_bag(data: &Value) -> Value {
    let bag_id = to_bag_resource_id(data.get("bagId").and_then(Value::as_str).unwrap_or(""));
    let mut object = match data.as_object() {
        Some(map) => map.clone(),
        None => Map::new(),
    };
    object.insert("bagId".to_string(), Value::String(bag_id));
    Value::Object(object)
}

fn resource_id_for(action: &str, delivery_id: &str, normalized: &Value) -> String {
    if action == "returnBag" {
        normalized
            .get("bagId")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        delivery_id.to_string()
    }
}

fn find_open(queue: &[Value], resource_id: &str, action: &str) -> Option<usize> {
    queue.iter().position(|item| {
        item.get("deliveryId").and_then(Value::as_str) == Some(resource_id)
            && item.get("action").and_then(Value::as_str) == Some(action)
            && item.get("status").and_then(Value::as_str) != Some("synced")
    })
}

fn should_skip(item: &Value) -> bool {
    item.get("status").and_then(Value::as_str) == Some("synced")
        || item.get("retryable") == Some(&Value::Bool(false))
}

fn read_queue(storage: &dyn KeyValueStore, key: &str) -> Result<Vec<Value>, SyncError> {
    let Some(raw) = storage.get(key)? else {
        return Ok(Vec::new());
    };
    if raw.is_empty() {
        // JSON.parse('') throws, so the JS queue is left untouched.
        return Err(SyncError::Message(INVALID_QUEUE.to_string()));
    }
    let parsed: Value =
        serde_json::from_str(&raw).map_err(|err| SyncError::Message(err.to_string()))?;
    match parsed {
        Value::Array(items) => Ok(items),
        _ => Err(SyncError::Message(INVALID_QUEUE.to_string())),
    }
}

fn write_queue(storage: &dyn KeyValueStore, key: &str, queue: &[Value]) -> Result<(), SyncError> {
    let raw = serde_json::to_string(queue).map_err(|err| SyncError::Message(err.to_string()))?;
    storage.set(key, &raw)?;
    Ok(())
}

fn json_str(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn js_path_segment(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(_) | Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => match number.as_f64() {
            Some(number) => number != 0.0,
            None => true,
        },
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn completion_payload(data: &Value, photo_url: Option<&str>) -> Value {
    let proof_value = data.get("proof").filter(|value| !value.is_null());
    let mut proof = match proof_value {
        Some(Value::Object(map)) => map.clone(),
        _ => Map::new(),
    };
    let images = match photo_url {
        Some(url) => Value::Array(vec![Value::String(url.to_string())]),
        None => match proof_value
            .and_then(|proof| proof.get("images"))
            .filter(|value| js_truthy(value))
        {
            Some(images) => images.clone(),
            None => Value::Array(Vec::new()),
        },
    };
    let proof_photo = match photo_url {
        Some(url) => Value::String(url.to_string()),
        None => match proof_value
            .and_then(|proof| proof.get("photoUrl"))
            .filter(|value| js_truthy(value))
        {
            Some(url) => url.clone(),
            None => Value::Null,
        },
    };
    proof.insert("images".to_string(), images);
    proof.insert("photoUrl".to_string(), proof_photo);
    let mut payload = Map::new();
    payload.insert("status".to_string(), Value::String("delivered".to_string()));
    payload.insert("proof".to_string(), Value::Object(proof));
    if let Some(url) = photo_url {
        payload.insert("photoUrl".to_string(), Value::String(url.to_string()));
    }
    if let Some(bag_id) = data.get("bagId").filter(|value| js_truthy(value)) {
        payload.insert("bagId".to_string(), bag_id.clone());
    }
    if let Some(location) = data.get("location").filter(|value| js_truthy(value)) {
        payload.insert("location".to_string(), location.clone());
    }
    Value::Object(payload)
}

fn is_non_retryable_message(message: &str) -> bool {
    message == SESSION_CHANGED
        || message == "Invalid bag id"
        || message.starts_with("Unknown sync action:")
}

fn clone_result(result: &Result<Vec<Value>, SyncError>) -> Result<Vec<Value>, SyncError> {
    match result {
        Ok(items) => Ok(items.clone()),
        Err(err) => Err(clone_sync_error(err)),
    }
}

fn clone_sync_error(err: &SyncError) -> SyncError {
    match err {
        SyncError::Message(message) => SyncError::Message(message.clone()),
        SyncError::Api(err) => SyncError::Api(err.clone()),
        SyncError::Storage(err) => SyncError::Storage(StorageError::Message(err.to_string())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::{lock_mutex, INVALID_QUEUE, SESSION_CHANGED, TOKEN_KEY};
    use crate::api::{
        ApiClient, ApiError, HttpTransport, RecordedRequest, ScriptedTransport,
        DEFAULT_API_BASE_URL,
    };
    use crate::domain::unix_ms_now;
    use crate::storage::{KeyValueStore, MemoryStore};
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Condvar, Mutex};
    use std::time::Duration;

    fn setup() -> (OfflineSync, ScriptedTransport, Arc<dyn KeyValueStore>) {
        let store: Arc<dyn KeyValueStore> = Arc::new(MemoryStore::new());
        let transport = ScriptedTransport::new();
        let api = Arc::new(ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            Arc::clone(&store),
        ));
        (OfflineSync::new(Arc::clone(&store), api), transport, store)
    }

    fn offline_with(
        transport: Arc<dyn HttpTransport>,
    ) -> (Arc<OfflineSync>, Arc<dyn KeyValueStore>) {
        let store: Arc<dyn KeyValueStore> = Arc::new(MemoryStore::new());
        let api = Arc::new(ApiClient::new(
            DEFAULT_API_BASE_URL,
            transport,
            Arc::clone(&store),
        ));
        (Arc::new(OfflineSync::new(Arc::clone(&store), api)), store)
    }

    fn api_url(path: &str) -> String {
        format!("{DEFAULT_API_BASE_URL}{path}")
    }

    fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn json_body(request: &RecordedRequest) -> Value {
        serde_json::from_slice(request.body.as_ref().unwrap()).unwrap()
    }

    fn statuses(queue: &[Value]) -> Vec<&str> {
        queue
            .iter()
            .map(|item| item["status"].as_str().unwrap())
            .collect()
    }

    struct TempPhoto {
        path: std::path::PathBuf,
    }

    impl TempPhoto {
        fn create() -> Self {
            static SEQ: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "matter-offline-sync-{}-{}-{}.jpg",
                std::process::id(),
                unix_ms_now(),
                SEQ.fetch_add(1, Ordering::SeqCst)
            ));
            std::fs::write(&path, b"photo-bytes").unwrap();
            Self { path }
        }

        fn uri(&self) -> String {
            format!("file://{}", self.path.display())
        }
    }

    impl Drop for TempPhoto {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
        }
    }

    struct GateTransport {
        started: Mutex<bool>,
        started_cv: Condvar,
        release: Mutex<bool>,
        release_cv: Condvar,
        urls: Mutex<Vec<String>>,
    }

    impl GateTransport {
        fn new() -> Self {
            Self {
                started: Mutex::new(false),
                started_cv: Condvar::new(),
                release: Mutex::new(false),
                release_cv: Condvar::new(),
                urls: Mutex::new(Vec::new()),
            }
        }

        fn wait_started(&self) {
            let mut started = lock_mutex(&self.started);
            while !*started {
                started = self
                    .started_cv
                    .wait(started)
                    .unwrap_or_else(|err| err.into_inner());
            }
        }

        fn release(&self) {
            let mut release = lock_mutex(&self.release);
            *release = true;
            self.release_cv.notify_all();
        }

        fn urls(&self) -> Vec<String> {
            lock_mutex(&self.urls).clone()
        }
    }

    impl HttpTransport for GateTransport {
        fn round_trip(
            &self,
            _method: &str,
            url: &str,
            _headers: &[(String, String)],
            _body: Option<Vec<u8>>,
            _timeout: Duration,
        ) -> Result<(u16, Vec<u8>), ApiError> {
            lock_mutex(&self.urls).push(url.to_string());
            {
                let mut started = lock_mutex(&self.started);
                *started = true;
                self.started_cv.notify_all();
            }
            let mut release = lock_mutex(&self.release);
            while !*release {
                release = self
                    .release_cv
                    .wait(release)
                    .unwrap_or_else(|err| err.into_inner());
            }
            Ok((200, br#"{"ok":true}"#.to_vec()))
        }
    }

    struct TokenSwapTransport {
        storage: Arc<dyn KeyValueStore>,
        calls: Mutex<Vec<RecordedRequest>>,
    }

    impl TokenSwapTransport {
        fn new(storage: Arc<dyn KeyValueStore>) -> Self {
            Self {
                storage,
                calls: Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> Vec<RecordedRequest> {
            lock_mutex(&self.calls).clone()
        }
    }

    impl HttpTransport for TokenSwapTransport {
        fn round_trip(
            &self,
            method: &str,
            url: &str,
            headers: &[(String, String)],
            body: Option<Vec<u8>>,
            timeout: Duration,
        ) -> Result<(u16, Vec<u8>), ApiError> {
            let mut calls = lock_mutex(&self.calls);
            let first = calls.is_empty();
            calls.push(RecordedRequest {
                method: method.to_string(),
                url: url.to_string(),
                headers: headers.to_vec(),
                body,
                timeout,
            });
            drop(calls);
            if first {
                self.storage.set(TOKEN_KEY, "new-token").unwrap();
                Ok((200, br#"{"url":"https://cdn.example/p.jpg"}"#.to_vec()))
            } else {
                Ok((200, br#"{"ok":true}"#.to_vec()))
            }
        }
    }

    #[test]
    fn network_failure_retries_without_aborting_the_batch() {
        let (sync, transport, store) = setup();
        store.set(TOKEN_KEY, "batch-token").unwrap();
        sync.add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        sync.add_to_sync_queue("b", "completeDelivery", &json!({}), None)
            .unwrap();
        transport.enqueue_network_error();
        transport.enqueue(200, br#"{"ok":true}"#);
        let first = sync.process_sync_queue().unwrap();
        assert_eq!(statuses(&first), vec!["failed", "synced"]);
        assert_eq!(
            first[0]["error"],
            "Network error. Please check your connection."
        );
        assert_eq!(first[0]["retries"], 1);
        assert_eq!(first[0]["retryable"], true);
        assert!(first[1]["error"].is_null());
        assert_eq!(first[1]["retries"], 0);
        assert!(first[1].get("retryable").is_none());
        assert_eq!(first, sync.get_sync_queue().unwrap());
        let requests = transport.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].method, "POST");
        assert_eq!(requests[0].url, api_url("/deliveries/a/complete"));
        assert_eq!(requests[1].url, api_url("/deliveries/b/complete"));
        assert_eq!(json_body(&requests[0]), json!({}));
        assert_eq!(
            header(&requests[0].headers, "Authorization"),
            Some("Bearer batch-token")
        );
        assert_eq!(
            header(&requests[1].headers, "Authorization"),
            Some("Bearer batch-token")
        );
        transport.enqueue(200, br#"{"ok":true}"#);
        let second = sync.process_sync_queue().unwrap();
        assert_eq!(statuses(&second), vec!["synced", "synced"]);
        assert_eq!(second[0]["retries"], 1);
        assert!(second[0]["error"].is_null());
        assert_eq!(transport.requests().len(), 3);
        assert_eq!(
            transport.requests()[2].url,
            api_url("/deliveries/a/complete")
        );
    }

    #[test]
    fn pending_duplicate_updates_data_in_place() {
        let (sync, _, store) = setup();
        let first = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({"proof": {"n": 1}}), None)
            .unwrap();
        let raw = store.get(SYNC_QUEUE_KEY).unwrap().unwrap();
        assert!(!raw.contains("retryable"));
        assert!(first["id"]
            .as_str()
            .unwrap()
            .starts_with("a_completeDelivery_"));
        assert!(first["id"].as_str().unwrap().ends_with("_1"));
        assert!(first.get("retryable").is_none());
        assert_eq!(first["status"], "pending");
        assert_eq!(first["retries"], 0);
        assert!(first["timestamp"].as_str().unwrap().ends_with('Z'));
        let second = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({"proof": {"n": 2}}), None)
            .unwrap();
        assert_eq!(first["id"], second["id"]);
        assert_eq!(first["timestamp"], second["timestamp"]);
        assert_eq!(second["retries"], 0);
        assert_eq!(second["data"]["proof"]["n"], 2);
        assert_eq!(second["status"], "pending");
        assert!(second["error"].is_null());
        assert_eq!(second["retryable"], true);
        assert_eq!(sync.get_sync_queue().unwrap().len(), 1);
        let third = sync
            .add_to_sync_queue("b", "completeDelivery", &json!({}), None)
            .unwrap();
        assert!(third["id"].as_str().unwrap().ends_with("_2"));
        assert_eq!(sync.get_sync_queue().unwrap().len(), 2);
    }

    #[test]
    fn syncing_item_with_equal_data_is_not_duplicated() {
        let (sync, _, store) = setup();
        let raw = r#"[{"id":"a_completeDelivery_1_1","deliveryId":"a","action":"completeDelivery","data":{"b":1,"a":2},"timestamp":"2026-01-01T00:00:00.000Z","status":"syncing","retries":4}]"#;
        store.set(SYNC_QUEUE_KEY, raw).unwrap();
        let returned = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({"a": 2, "b": 1}), None)
            .unwrap();
        assert_eq!(returned["id"], "a_completeDelivery_1_1");
        assert_eq!(returned["status"], "syncing");
        assert_eq!(returned["retries"], 4);
        assert!(returned.get("retryable").is_none());
        assert_eq!(store.get(SYNC_QUEUE_KEY).unwrap().as_deref(), Some(raw));
        assert_eq!(sync.get_sync_queue().unwrap().len(), 1);
    }

    #[test]
    fn generation_mismatch_rejects_without_writing() {
        let (sync, _, store) = setup();
        assert_eq!(sync.get_session_generation(), 0);
        let seen = sync.get_session_generation();
        sync.configure_account(Some("user-1")).unwrap();
        assert_ne!(sync.get_session_generation(), seen);
        let err = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({}), Some(seen))
            .unwrap_err();
        assert_eq!(err.to_string(), "Session changed. Please try again.");
        assert!(!err.retryable());
        assert!(store.get(SYNC_QUEUE_KEY).unwrap().is_none());
        assert!(store.get("delivery_sync_queue:user-1").unwrap().is_none());
        assert!(sync.get_sync_queue().unwrap().is_empty());
        let current = sync.get_session_generation();
        let item = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({}), Some(current))
            .unwrap();
        assert_eq!(item["deliveryId"], "a");
        assert!(store.get("delivery_sync_queue:user-1").unwrap().is_some());
    }

    #[test]
    fn configure_account_scopes_queue_without_migrating_unscoped_items() {
        let (sync, transport, store) = setup();
        let unscoped = r#"[{"id":"old","deliveryId":"z","action":"completeDelivery","data":{},"status":"pending","retries":0}]"#;
        store.set(SYNC_QUEUE_KEY, unscoped).unwrap();
        sync.configure_account(Some("user-1")).unwrap();
        assert!(sync.get_sync_queue().unwrap().is_empty());
        assert_eq!(
            store.get(SYNC_QUEUE_KEY).unwrap().as_deref(),
            Some(unscoped)
        );
        sync.add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        let scoped = store.get("delivery_sync_queue:user-1").unwrap().unwrap();
        assert!(scoped.contains("\"deliveryId\":\"a\""));
        assert_eq!(
            store.get(SYNC_QUEUE_KEY).unwrap().as_deref(),
            Some(unscoped)
        );
        sync.configure_account(Some("user-2")).unwrap();
        assert!(sync.get_sync_queue().unwrap().is_empty());
        sync.process_sync_queue().unwrap();
        assert!(transport.requests().is_empty());
        sync.configure_account(Some("user-1")).unwrap();
        assert_eq!(sync.get_sync_queue().unwrap()[0]["deliveryId"], "a");
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "pending");
        sync.configure_account(None).unwrap();
        assert_eq!(sync.get_sync_queue().unwrap()[0]["deliveryId"], "z");
        assert_eq!(
            store.get(SYNC_QUEUE_KEY).unwrap().as_deref(),
            Some(unscoped)
        );
    }

    #[test]
    fn return_bag_normalizes_bag_id_in_stored_data_and_patch_path() {
        let (sync, transport, _) = setup();
        let item = sync
            .add_to_sync_queue(
                "ignored",
                "returnBag",
                &json!({"bagId": "bag_0042", "notes": "n"}),
                None,
            )
            .unwrap();
        assert_eq!(item["deliveryId"], "BAG-0042");
        assert_eq!(item["data"]["bagId"], "BAG-0042");
        assert_eq!(item["data"]["notes"], "n");
        assert!(item["id"]
            .as_str()
            .unwrap()
            .starts_with("BAG-0042_returnBag_"));
        transport.enqueue(200, br#"{}"#);
        sync.process_sync_queue().unwrap();
        let request = &transport.requests()[0];
        assert_eq!(request.method, "PATCH");
        assert_eq!(request.url, api_url("/bags/BAG-0042/return"));
        let body = json_body(request);
        assert_eq!(body["bagId"], "BAG-0042");
        assert_eq!(body["notes"], "n");
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "synced");
    }

    #[test]
    fn repeated_return_bag_submissions_keep_one_item() {
        let (sync, _, _) = setup();
        let first = sync
            .add_to_sync_queue(
                "x",
                "returnBag",
                &json!({"bagId": "bag_0042", "notes": "a"}),
                None,
            )
            .unwrap();
        let second = sync
            .add_to_sync_queue(
                "y",
                "returnBag",
                &json!({"bagId": "BAG-0042", "notes": "b"}),
                None,
            )
            .unwrap();
        assert_eq!(first["id"], second["id"]);
        assert_eq!(second["data"]["bagId"], "BAG-0042");
        assert_eq!(second["data"]["notes"], "b");
        assert_eq!(second["status"], "pending");
        assert_eq!(sync.get_sync_queue().unwrap().len(), 1);
    }

    #[test]
    fn empty_queue_string_is_not_overwritten() {
        let (sync, _, store) = setup();
        store.set(SYNC_QUEUE_KEY, "").unwrap();
        let err = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "Invalid offline queue. Saved actions have not been overwritten."
        );
        assert_eq!(store.get(SYNC_QUEUE_KEY).unwrap().as_deref(), Some(""));
    }

    #[test]
    fn non_array_queue_is_rejected_without_overwrite() {
        let (sync, _, store) = setup();
        store.set(SYNC_QUEUE_KEY, r#"{"bad":true}"#).unwrap();
        let err = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap_err();
        assert_eq!(
            err.to_string(),
            "Invalid offline queue. Saved actions have not been overwritten."
        );
        assert!(err.retryable());
        assert_eq!(
            store.get(SYNC_QUEUE_KEY).unwrap().as_deref(),
            Some(r#"{"bad":true}"#)
        );
        assert!(sync.get_sync_queue().is_err());
    }

    #[test]
    fn corrupt_queue_is_reported_without_overwriting() {
        let (sync, _, store) = setup();
        store.set(SYNC_QUEUE_KEY, "{broken").unwrap();
        let err = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap_err();
        assert!(err.retryable());
        assert_eq!(
            store.get(SYNC_QUEUE_KEY).unwrap().as_deref(),
            Some("{broken")
        );
    }

    #[test]
    fn clear_synced_items_keeps_failed_and_pending() {
        let (sync, _, store) = setup();
        store
            .set(
                SYNC_QUEUE_KEY,
                &json!([
                    {"id":"1","deliveryId":"a","action":"completeDelivery","data":{},"status":"synced","retries":0},
                    {"id":"2","deliveryId":"b","action":"completeDelivery","data":{},"status":"failed","retries":1,"retryable":false},
                    {"id":"3","deliveryId":"c","action":"completeDelivery","data":{},"status":"pending","retries":0}
                ])
                .to_string(),
            )
            .unwrap();
        sync.clear_synced_items().unwrap();
        let queue = sync.get_sync_queue().unwrap();
        assert_eq!(
            queue
                .iter()
                .map(|item| item["deliveryId"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["b", "c"]
        );
    }

    #[test]
    fn clear_all_removes_the_key() {
        let (sync, _, store) = setup();
        sync.add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        sync.clear_all().unwrap();
        assert_eq!(store.get(SYNC_QUEUE_KEY).unwrap(), None);
        assert!(sync.get_sync_queue().unwrap().is_empty());
    }

    #[test]
    fn unknown_action_marks_failed_not_retryable() {
        let (sync, transport, _) = setup();
        sync.add_to_sync_queue("a", "nope", &json!({}), None)
            .unwrap();
        sync.process_sync_queue().unwrap();
        let item = sync.get_sync_queue().unwrap();
        assert_eq!(item[0]["status"], "failed");
        assert_eq!(item[0]["retryable"], false);
        assert_eq!(item[0]["error"], "Unknown sync action: nope");
        assert_eq!(item[0]["retries"], 1);
        assert!(transport.requests().is_empty());
        sync.process_sync_queue().unwrap();
        assert_eq!(sync.get_sync_queue().unwrap()[0]["retries"], 1);
        assert!(transport.requests().is_empty());
    }

    #[test]
    fn complete_delivery_with_photo_uploads_then_posts_photo_url() {
        let (sync, transport, store) = setup();
        let photo = TempPhoto::create();
        store.set(TOKEN_KEY, "photo-token").unwrap();
        sync.add_to_sync_queue(
            "a",
            "completeDeliveryWithPhoto",
            &json!({
                "photo": {"uri": photo.uri()},
                "proof": {"verified": true},
                "location": {"lat": 25, "lng": 55}
            }),
            None,
        )
        .unwrap();
        transport.enqueue(200, br#"{"url":"https://cdn.example/p.jpg"}"#);
        transport.enqueue(200, br#"{"ok":true}"#);
        sync.process_sync_queue().unwrap();
        let requests = transport.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].method, "POST");
        assert_eq!(requests[0].url, api_url("/upload/delivery-photo"));
        assert_eq!(requests[1].url, api_url("/deliveries/a/complete"));
        let content_type = header(&requests[0].headers, "Content-Type").unwrap();
        assert!(content_type.starts_with("multipart/form-data; boundary="));
        assert!(requests[0]
            .body
            .as_ref()
            .unwrap()
            .windows(b"photo-bytes".len())
            .any(|window| window == b"photo-bytes"));
        assert_eq!(
            header(&requests[0].headers, "Authorization"),
            Some("Bearer photo-token")
        );
        assert_eq!(
            header(&requests[1].headers, "Authorization"),
            Some("Bearer photo-token")
        );
        let body = json_body(&requests[1]);
        assert_eq!(body["status"], "delivered");
        assert_eq!(body["photoUrl"], "https://cdn.example/p.jpg");
        assert_eq!(body["location"]["lat"], 25);
        assert_eq!(body["location"]["lng"], 55);
        assert_eq!(body["proof"]["verified"], true);
        assert_eq!(body["proof"]["images"][0], "https://cdn.example/p.jpg");
        assert_eq!(body["proof"]["photoUrl"], "https://cdn.example/p.jpg");
        assert!(body.get("bagId").is_none());
        let queue = sync.get_sync_queue().unwrap();
        assert_eq!(queue[0]["status"], "synced");
        assert_eq!(queue[0]["data"]["photoUrl"], "https://cdn.example/p.jpg");
    }

    #[test]
    fn photo_replay_reuses_uploaded_url_after_completion_fails() {
        let (sync, transport, _) = setup();
        let photo = TempPhoto::create();
        sync.add_to_sync_queue(
            "a",
            "completeDeliveryWithPhoto",
            &json!({"photo": {"uri": photo.uri()}, "proof": {}}),
            None,
        )
        .unwrap();
        transport.enqueue(200, br#"{"url":"https://cdn.example/p.jpg"}"#);
        transport.enqueue_network_error();
        sync.process_sync_queue().unwrap();
        let failed = sync.get_sync_queue().unwrap();
        assert_eq!(failed[0]["status"], "failed");
        assert_eq!(failed[0]["retryable"], true);
        assert_eq!(failed[0]["data"]["photoUrl"], "https://cdn.example/p.jpg");
        assert_eq!(transport.requests().len(), 2);
        transport.enqueue(200, br#"{"ok":true}"#);
        sync.process_sync_queue().unwrap();
        let requests = transport.requests();
        assert_eq!(requests.len(), 3);
        assert_eq!(requests[2].url, api_url("/deliveries/a/complete"));
        assert_eq!(
            json_body(&requests[2])["photoUrl"],
            "https://cdn.example/p.jpg"
        );
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "synced");
    }

    #[test]
    fn falsy_bag_id_is_omitted_and_existing_proof_images_are_kept() {
        let (sync, transport, _) = setup();
        sync.add_to_sync_queue(
            "a",
            "completeDeliveryWithPhoto",
            &json!({
                "proof": {"images": ["keep-me"], "photoUrl": "proof-photo"},
                "bagId": "",
                "location": null
            }),
            None,
        )
        .unwrap();
        transport.enqueue(200, br#"{}"#);
        sync.process_sync_queue().unwrap();
        assert_eq!(transport.requests().len(), 1);
        assert_eq!(
            transport.requests()[0].url,
            api_url("/deliveries/a/complete")
        );
        let body = json_body(&transport.requests()[0]);
        assert_eq!(body["proof"]["images"][0], "keep-me");
        assert_eq!(body["proof"]["photoUrl"], "proof-photo");
        assert!(body.get("photoUrl").is_none());
        assert!(body.get("bagId").is_none());
        assert!(body.get("location").is_none());
    }

    #[test]
    fn invalid_photo_is_not_retryable() {
        let (sync, transport, _) = setup();
        sync.add_to_sync_queue(
            "a",
            "completeDeliveryWithPhoto",
            &json!({"photo": {"noUri": true}, "proof": {}}),
            None,
        )
        .unwrap();
        sync.process_sync_queue().unwrap();
        let item = &sync.get_sync_queue().unwrap()[0];
        assert_eq!(item["status"], "failed");
        assert_eq!(item["retryable"], false);
        assert_eq!(item["error"], "Invalid delivery photo format");
        assert!(transport.requests().is_empty());
    }

    #[test]
    fn http_400_is_not_retryable_and_http_500_is_retryable() {
        let (sync, transport, _) = setup();
        let created = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        transport.enqueue(400, br#"{"message":"Rejected"}"#);
        sync.process_sync_queue().unwrap();
        sync.process_sync_queue().unwrap();
        assert_eq!(transport.requests().len(), 1);
        let failed = sync.get_sync_queue().unwrap();
        assert_eq!(failed[0]["status"], "failed");
        assert_eq!(failed[0]["retryable"], false);
        assert_eq!(failed[0]["error"], "Rejected");
        assert_eq!(failed[0]["retries"], 1);
        let edited = sync
            .add_to_sync_queue("a", "completeDelivery", &json!({"proof": 1}), None)
            .unwrap();
        assert_eq!(edited["id"], created["id"]);
        assert_eq!(edited["status"], "pending");
        assert_eq!(edited["retryable"], true);
        assert!(edited["error"].is_null());
        assert_eq!(edited["retries"], 1);
        assert_eq!(edited["data"]["proof"], 1);
        transport.enqueue(200, br#"{}"#);
        sync.process_sync_queue().unwrap();
        assert_eq!(transport.requests().len(), 2);
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "synced");

        let (sync, transport, _) = setup();
        sync.add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        transport.enqueue(500, b"nope");
        sync.process_sync_queue().unwrap();
        let failed = &sync.get_sync_queue().unwrap()[0];
        assert_eq!(failed["status"], "failed");
        assert_eq!(failed["retryable"], true);
        assert!(failed["error"].as_str().unwrap().contains("500"));
        transport.enqueue(200, br#"{}"#);
        sync.process_sync_queue().unwrap();
        assert_eq!(transport.requests().len(), 2);
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "synced");
    }

    #[test]
    fn explicit_bearer_is_token_from_sync_start() {
        let store: Arc<dyn KeyValueStore> = Arc::new(MemoryStore::new());
        let transport = Arc::new(TokenSwapTransport::new(Arc::clone(&store)));
        let transport_dyn: Arc<dyn HttpTransport> = transport.clone();
        let api = Arc::new(ApiClient::new(
            DEFAULT_API_BASE_URL,
            transport_dyn,
            Arc::clone(&store),
        ));
        let sync = OfflineSync::new(Arc::clone(&store), api);
        let photo = TempPhoto::create();
        sync.add_to_sync_queue(
            "a",
            "completeDeliveryWithPhoto",
            &json!({"photo": {"uri": photo.uri()}, "proof": {}}),
            None,
        )
        .unwrap();
        store.set(TOKEN_KEY, "old-token").unwrap();
        sync.process_sync_queue().unwrap();
        let calls = transport.calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].url, api_url("/upload/delivery-photo"));
        assert_eq!(calls[1].url, api_url("/deliveries/a/complete"));
        assert_eq!(
            header(&calls[0].headers, "Authorization"),
            Some("Bearer old-token")
        );
        assert_eq!(
            header(&calls[1].headers, "Authorization"),
            Some("Bearer old-token")
        );
        assert_eq!(
            json_body(&calls[1])["photoUrl"],
            "https://cdn.example/p.jpg"
        );
        assert_eq!(store.get(TOKEN_KEY).unwrap().as_deref(), Some("new-token"));
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "synced");
    }

    #[test]
    fn transient_failures_remain_retryable_after_five_attempts() {
        assert_eq!(MAX_SYNC_RETRIES, 5);
        let (sync, transport, _) = setup();
        sync.add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        for _ in 0..6 {
            transport.enqueue_network_error();
            sync.process_sync_queue().unwrap();
        }
        assert_eq!(transport.requests().len(), 6);
        let item = &sync.get_sync_queue().unwrap()[0];
        assert_eq!(item["status"], "failed");
        assert_eq!(item["retryable"], true);
        assert_eq!(item["retries"], 6);
    }

    #[test]
    fn interrupted_syncing_item_is_retried() {
        let (sync, transport, store) = setup();
        store
            .set(
                SYNC_QUEUE_KEY,
                r#"[{"id":"a_completeDelivery_1_1","deliveryId":"a","action":"completeDelivery","data":{"n":1},"timestamp":"2026-01-01T00:00:00.000Z","status":"syncing","retries":0}]"#,
            )
            .unwrap();
        transport.enqueue(200, br#"{}"#);
        sync.process_sync_queue().unwrap();
        assert_eq!(transport.requests().len(), 1);
        assert_eq!(
            transport.requests()[0].url,
            api_url("/deliveries/a/complete")
        );
        assert_eq!(json_body(&transport.requests()[0])["n"], 1);
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "synced");
    }

    #[test]
    fn overlapping_processors_send_completion_once() {
        let gate = Arc::new(GateTransport::new());
        let transport: Arc<dyn HttpTransport> = gate.clone();
        let (sync, _) = offline_with(transport);
        sync.add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        let first = {
            let sync = Arc::clone(&sync);
            std::thread::spawn(move || sync.process_sync_queue())
        };
        gate.wait_started();
        let (tx, rx) = std::sync::mpsc::channel();
        let second = {
            let sync = Arc::clone(&sync);
            std::thread::spawn(move || {
                let _ = tx.send(());
                sync.process_sync_queue()
            })
        };
        rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(200));
        gate.release();
        let left = first.join().unwrap().unwrap();
        let right = second.join().unwrap().unwrap();
        assert_eq!(left, right);
        assert_eq!(left[0]["status"], "synced");
        assert_eq!(gate.urls(), vec![api_url("/deliveries/a/complete")]);
    }

    #[test]
    fn session_change_stops_remaining_replay() {
        let gate = Arc::new(GateTransport::new());
        let transport: Arc<dyn HttpTransport> = gate.clone();
        let (sync, _) = offline_with(transport);
        sync.configure_account(Some("driver-a")).unwrap();
        sync.add_to_sync_queue("a", "completeDelivery", &json!({}), None)
            .unwrap();
        sync.add_to_sync_queue("b", "completeDelivery", &json!({}), None)
            .unwrap();
        let running = {
            let sync = Arc::clone(&sync);
            std::thread::spawn(move || sync.process_sync_queue())
        };
        gate.wait_started();
        sync.configure_account(Some("driver-b")).unwrap();
        gate.release();
        let result = running.join().unwrap().unwrap();
        assert_eq!(statuses(&result), vec!["synced", "pending"]);
        assert_eq!(gate.urls(), vec![api_url("/deliveries/a/complete")]);
        assert!(sync.get_sync_queue().unwrap().is_empty());
        sync.configure_account(Some("driver-a")).unwrap();
        assert_eq!(
            statuses(&sync.get_sync_queue().unwrap()),
            vec!["synced", "pending"]
        );
    }

    #[test]
    fn changed_status_while_syncing_is_preserved_as_a_second_item() {
        let (sync, _, store) = setup();
        store
            .set(
                SYNC_QUEUE_KEY,
                r#"[{"id":"a_updateStatus_1_1","deliveryId":"a","action":"updateStatus","data":{"status":"cancelled"},"timestamp":"2026-01-01T00:00:00.000Z","status":"syncing","retries":2}]"#,
            )
            .unwrap();
        let next = sync
            .add_to_sync_queue("a", "updateStatus", &json!({"status": "pending"}), None)
            .unwrap();
        assert_ne!(next["id"], "a_updateStatus_1_1");
        assert_eq!(next["status"], "pending");
        assert!(next.get("retryable").is_none());
        let queue = sync.get_sync_queue().unwrap();
        assert_eq!(
            queue
                .iter()
                .map(|item| item["data"]["status"].as_str().unwrap())
                .collect::<Vec<_>>(),
            vec!["cancelled", "pending"]
        );
        assert_eq!(queue[0]["status"], "syncing");
        assert_eq!(queue[0]["retries"], 2);
    }

    #[test]
    fn concurrent_queue_additions_preserve_both_operations() {
        let (sync, _, _) = setup();
        let sync = Arc::new(sync);
        let mut handles = Vec::new();
        for delivery_id in ["a", "b"] {
            let sync = Arc::clone(&sync);
            handles.push(std::thread::spawn(move || {
                sync.add_to_sync_queue(delivery_id, "completeDelivery", &json!({}), None)
                    .unwrap()
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        let mut ids: Vec<_> = sync
            .get_sync_queue()
            .unwrap()
            .iter()
            .map(|item| item["deliveryId"].as_str().unwrap().to_string())
            .collect();
        ids.sort();
        assert_eq!(ids, vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn get_sync_status_prefers_failed_then_syncing_then_pending() {
        let (sync, _, store) = setup();
        store
            .set(
                SYNC_QUEUE_KEY,
                &json!([
                    {"id":"1","deliveryId":"a","action":"completeDelivery","status":"pending","data":{},"retries":0},
                    {"id":"2","deliveryId":"a","action":"updateStatus","status":"syncing","data":{},"retries":0},
                    {"id":"3","deliveryId":"a","action":"returnBag","status":"failed","data":{},"retries":1},
                    {"id":"4","deliveryId":"b","action":"completeDelivery","status":"pending","data":{},"retries":0},
                    {"id":"5","deliveryId":"c","action":"completeDelivery","status":"synced","data":{},"retries":0},
                    {"id":"6","deliveryId":"d","action":"completeDelivery","status":"syncing","data":{},"retries":0}
                ])
                .to_string(),
            )
            .unwrap();
        let (status, items) = sync.get_sync_status("a").unwrap();
        assert_eq!(status, "failed");
        assert_eq!(items.len(), 3);
        assert_eq!(sync.get_sync_status("b").unwrap().0, "pending");
        assert_eq!(sync.get_sync_status("c").unwrap().0, "synced");
        assert_eq!(sync.get_sync_status("d").unwrap().0, "syncing");
        let (status, items) = sync.get_sync_status("missing").unwrap();
        assert_eq!(status, "synced");
        assert!(items.is_empty());
    }

    #[test]
    fn same_account_configure_does_not_bump_generation() {
        let (sync, _, _) = setup();
        assert_eq!(sync.get_session_generation(), 0);
        sync.configure_account(None).unwrap();
        sync.configure_account(Some("")).unwrap();
        assert_eq!(sync.get_session_generation(), 0);
        sync.configure_account(Some("user-1")).unwrap();
        let generation = sync.get_session_generation();
        assert_eq!(generation, 1);
        sync.configure_account(Some("user-1")).unwrap();
        assert_eq!(sync.get_session_generation(), generation);
        sync.configure_account(Some("")).unwrap();
        assert_eq!(sync.get_session_generation(), generation + 1);
        assert!(sync.get_sync_queue().unwrap().is_empty());
    }

    #[test]
    fn update_status_and_location_use_put() {
        let (sync, transport, _) = setup();
        sync.add_to_sync_queue("d1", "updateStatus", &json!({"status": "cancelled"}), None)
            .unwrap();
        sync.add_to_sync_queue(
            "ignored",
            "updateLocation",
            &json!({"driverId": "driver-9", "lat": 1}),
            None,
        )
        .unwrap();
        sync.add_to_sync_queue("x", "updateLocation", &json!({"lat": 2}), None)
            .unwrap();
        transport.enqueue(200, br#"{}"#);
        transport.enqueue(200, br#"{}"#);
        transport.enqueue(200, br#"{}"#);
        sync.process_sync_queue().unwrap();
        let requests = transport.requests();
        assert_eq!(requests[0].method, "PUT");
        assert_eq!(requests[0].url, api_url("/deliveries/d1/status"));
        assert_eq!(json_body(&requests[0])["status"], "cancelled");
        assert_eq!(requests[1].method, "PUT");
        assert_eq!(requests[1].url, api_url("/drivers/driver-9/location"));
        assert_eq!(json_body(&requests[1])["driverId"], "driver-9");
        assert_eq!(requests[2].url, api_url("/drivers/undefined/location"));
        assert_eq!(json_body(&requests[2])["lat"], 2);
    }

    #[test]
    fn is_retryable_error_matches_api_classification() {
        assert!(!is_retryable_error(&ApiError::http(400, "no")));
        assert!(!is_retryable_error(&ApiError::http(401, "no")));
        assert!(is_retryable_error(&ApiError::http(408, "no")));
        assert!(is_retryable_error(&ApiError::http(429, "no")));
        assert!(is_retryable_error(&ApiError::http(500, "no")));
        assert!(is_retryable_error(&ApiError::network("no")));
        assert!(!is_retryable_error(&ApiError::rejected("no")));
        assert!(!SyncError::from(ApiError::http(400, "no")).retryable());
        assert!(SyncError::from(ApiError::network("no")).retryable());
        assert!(!SyncError::Message(SESSION_CHANGED.to_string()).retryable());
        assert!(!SyncError::Message("Unknown sync action: nope".to_string()).retryable());
        assert!(SyncError::Message(INVALID_QUEUE.to_string()).retryable());
        assert!(SyncError::Storage(StorageError::Message("disk".to_string())).retryable());
    }
}
