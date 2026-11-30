//! Deliveries and notification state ported from the Redux slices.
//! Fetches are synchronous, so the per-thunk generation check passes unless
//! `reset_session` bumps it before the result is written.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde_json::{json, Value};

use crate::api::{ApiClient, ApiError};
use crate::delivery_parser::{attach_display_status, parse_delivery_response};
use crate::offline_sync::{OfflineSync, SyncError};
use crate::services::{bag, delivery, driver};

const MAX_NOTIFICATIONS: usize = 30;
static NOTIFICATION_SEQ: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug)]
pub struct DeliveriesState {
    pub deliveries: Vec<Value>,
    pub all_deliveries: Vec<Value>,
    pub history: Vec<Value>,
    pub meta: Option<Value>,
    pub loading: bool,
    pub error: Option<String>,
    pub show_today_only: bool,
    pub completed_deliveries: Vec<String>,
    pub sync_queue: Vec<Value>,
    pub sync_status: String,
    pub sync_error: Option<String>,
}

impl DeliveriesState {
    fn initial() -> Self {
        Self {
            deliveries: Vec::new(),
            all_deliveries: Vec::new(),
            history: Vec::new(),
            meta: None,
            loading: false,
            error: None,
            show_today_only: true,
            completed_deliveries: Vec::new(),
            sync_queue: Vec::new(),
            sync_status: "idle".to_string(),
            sync_error: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct NotificationItem {
    pub id: String,
    pub title: String,
    pub body: String,
    pub type_name: Option<String>,
    pub delivery_id: Option<String>,
    pub received_at: i64,
    pub read: bool,
}

#[derive(Clone, Debug)]
pub struct NotificationsState {
    pub items: Vec<NotificationItem>,
}

impl NotificationsState {
    fn initial() -> Self {
        Self { items: Vec::new() }
    }
}

pub struct AppStore {
    pub deliveries: DeliveriesState,
    pub notifications: NotificationsState,
    api: Arc<ApiClient>,
    sync: Arc<OfflineSync>,
    fetch_driver_gen: u64,
    fetch_all_gen: u64,
    fetch_history_gen: u64,
}

impl AppStore {
    pub fn new(api: Arc<ApiClient>, sync: Arc<OfflineSync>) -> Self {
        Self {
            deliveries: DeliveriesState::initial(),
            notifications: NotificationsState::initial(),
            api,
            sync,
            fetch_driver_gen: 0,
            fetch_all_gen: 0,
            fetch_history_gen: 0,
        }
    }

    pub fn reset_session(&mut self) {
        self.deliveries = DeliveriesState::initial();
        self.notifications = NotificationsState::initial();
        self.fetch_driver_gen = self.fetch_driver_gen.wrapping_add(1);
        self.fetch_all_gen = self.fetch_all_gen.wrapping_add(1);
        self.fetch_history_gen = self.fetch_history_gen.wrapping_add(1);
    }

    pub fn toggle_show_today_only(&mut self) {
        self.deliveries.show_today_only = !self.deliveries.show_today_only;
    }

    pub fn set_show_today_only(&mut self, value: bool) {
        self.deliveries.show_today_only = value;
    }

    pub fn mark_delivery_completed(&mut self, id: &str) {
        if !self
            .deliveries
            .completed_deliveries
            .iter()
            .any(|existing| existing == id)
        {
            self.deliveries.completed_deliveries.push(id.to_string());
        }
    }

    pub fn clear_completed_deliveries(&mut self) {
        self.deliveries.completed_deliveries.clear();
    }

    pub fn clear_error(&mut self) {
        self.deliveries.error = None;
    }

    pub fn clear_sync_error(&mut self) {
        self.deliveries.sync_error = None;
    }

    pub fn record_queued_action(&mut self, item: &Value) {
        upsert_queue_item(&mut self.deliveries.sync_queue, item);
        apply_queue(&mut self.deliveries, std::slice::from_ref(item));
    }

    pub fn fetch_driver_deliveries(&mut self, driver_id: &str) -> Result<(), String> {
        self.fetch_driver_gen = self.fetch_driver_gen.wrapping_add(1);
        let generation = self.fetch_driver_gen;
        self.deliveries.loading = true;
        self.deliveries.error = None;
        let loaded = read_today(&self.api, &self.sync, driver_id);
        if self.fetch_driver_gen != generation {
            return Ok(());
        }
        match loaded {
            Ok((deliveries, meta, queue)) => {
                self.deliveries.loading = false;
                self.deliveries.deliveries = deliveries;
                self.deliveries.meta = Some(meta);
                self.deliveries.sync_queue = queue;
                Ok(())
            }
            Err(message) => self.mark_load_error(message),
        }
    }

    pub fn fetch_all_deliveries(&mut self, driver_id: &str) -> Result<(), String> {
        self.fetch_all_gen = self.fetch_all_gen.wrapping_add(1);
        let generation = self.fetch_all_gen;
        self.deliveries.loading = true;
        self.deliveries.error = None;
        let loaded = read_all(&self.api, driver_id);
        if self.fetch_all_gen != generation {
            return Ok(());
        }
        match loaded {
            Ok((deliveries, meta)) => {
                self.deliveries.loading = false;
                self.deliveries.all_deliveries = deliveries;
                self.deliveries.meta = Some(meta);
                Ok(())
            }
            Err(message) => self.mark_load_error(message),
        }
    }

    pub fn fetch_delivery_history(
        &mut self,
        driver_id: &str,
        date_from: Option<&str>,
        date_to: Option<&str>,
    ) -> Result<(), String> {
        self.fetch_history_gen = self.fetch_history_gen.wrapping_add(1);
        let generation = self.fetch_history_gen;
        self.deliveries.loading = true;
        self.deliveries.error = None;
        let loaded = read_history(&self.api, driver_id, date_from, date_to);
        if self.fetch_history_gen != generation {
            return Ok(());
        }
        match loaded {
            Ok(history) => {
                self.deliveries.loading = false;
                self.deliveries.history = history;
                Ok(())
            }
            Err(message) => self.mark_load_error(message),
        }
    }

    pub fn complete_delivery(
        &mut self,
        delivery_id: &str,
        proof: &Value,
        photo_url: Option<&str>,
        bag_id: Option<&str>,
        location: Option<&Value>,
    ) -> Result<Value, String> {
        let session = self.begin_sync_mutation();
        let payload = completion_body(proof, photo_url, bag_id, location);
        let result = delivery::complete_delivery(&self.api, delivery_id, &payload);
        match result {
            Ok(value) => self.finish_ok(delivery_id, Some("delivered"), value),
            Err(err) => self.save_for_retry(
                err,
                delivery_id,
                "completeDelivery",
                &payload,
                session,
                Some("delivered"),
            ),
        }
    }

    pub fn update_delivery_status(
        &mut self,
        delivery_id: &str,
        status: &str,
        proof: Option<&Value>,
    ) -> Result<Value, String> {
        let session = self.begin_sync_mutation();
        let payload = status_body(status, proof);
        let result = delivery::update_delivery_status(&self.api, delivery_id, status, proof, None);
        match result {
            Ok(value) => self.finish_ok(delivery_id, Some(status), value),
            Err(err) => self.save_for_retry(
                err,
                delivery_id,
                "updateStatus",
                &payload,
                session,
                Some(status),
            ),
        }
    }

    pub fn return_bag(
        &mut self,
        bag_id: &str,
        notes: Option<&str>,
        photo_url: Option<&str>,
    ) -> Result<Value, String> {
        let session = self.begin_sync_mutation();
        let notes = notes.unwrap_or("");
        let photo = photo_url.filter(|value| !value.is_empty());
        let payload = return_body(bag_id, notes, photo);
        let result = bag::return_bag(&self.api, bag_id, notes, photo);
        match result {
            Ok(value) => self.finish_ok(bag_id, None, value),
            Err(err) => self.save_for_retry(err, bag_id, "returnBag", &payload, session, None),
        }
    }

    pub fn process_sync_queue(&mut self) -> Result<Vec<Value>, String> {
        let session = self.begin_sync_mutation();
        match self.sync.process_sync_queue() {
            Ok(queue) => {
                if self.sync.get_session_generation() != session {
                    return Err(self.mark_sync_error("Session changed. Please refresh."));
                }
                if let Err(err) = self.sync.clear_synced_items() {
                    return Err(self.mark_sync_error(sync_error_text(&err)));
                }
                self.deliveries.sync_queue = queue.clone();
                apply_queue(&mut self.deliveries, &queue);
                if queue
                    .iter()
                    .any(|item| item.get("status").and_then(Value::as_str) == Some("failed"))
                {
                    self.deliveries.sync_status = "error".to_string();
                    self.deliveries.sync_error = Some(
                        "Some saved actions could not be synced. Pull to refresh to retry."
                            .to_string(),
                    );
                } else {
                    self.deliveries.sync_status = "idle".to_string();
                    self.deliveries.sync_error = None;
                }
                Ok(queue)
            }
            Err(err) => Err(self.mark_sync_error(sync_error_text(&err))),
        }
    }

    pub fn add_notification(
        &mut self,
        id: Option<&str>,
        title: Option<&str>,
        body: Option<&str>,
        type_name: Option<&str>,
        delivery_id: Option<&str>,
        read: bool,
    ) {
        let id = match id {
            Some(value) if !value.is_empty() => value.to_string(),
            _ => next_notification_id(),
        };
        if let Some(existing) = self
            .notifications
            .items
            .iter_mut()
            .find(|item| item.id == id)
        {
            existing.read = existing.read || read;
            return;
        }
        self.notifications.items.insert(
            0,
            NotificationItem {
                id,
                title: match title {
                    Some(value) if !value.is_empty() => value.to_string(),
                    _ => "Notification".to_string(),
                },
                body: body.unwrap_or("").to_string(),
                type_name: blank_to_none(type_name),
                delivery_id: blank_to_none(delivery_id),
                received_at: crate::domain::unix_ms_now(),
                read,
            },
        );
        if self.notifications.items.len() > MAX_NOTIFICATIONS {
            self.notifications.items.truncate(MAX_NOTIFICATIONS);
        }
    }

    pub fn mark_one_read(&mut self, id: &str) {
        if let Some(item) = self
            .notifications
            .items
            .iter_mut()
            .find(|item| item.id == id)
        {
            item.read = true;
        }
    }

    pub fn mark_all_read(&mut self) {
        for item in &mut self.notifications.items {
            item.read = true;
        }
    }

    fn begin_sync_mutation(&mut self) -> u64 {
        self.deliveries.sync_status = "syncing".to_string();
        self.sync.get_session_generation()
    }

    fn finish_ok(
        &mut self,
        id: &str,
        local_status: Option<&str>,
        value: Value,
    ) -> Result<Value, String> {
        if let Some(status) = local_status {
            set_local_status(&mut self.deliveries, id, status);
        }
        self.deliveries.sync_status = "idle".to_string();
        self.deliveries.sync_error = None;
        Ok(value)
    }

    fn save_for_retry(
        &mut self,
        err: ApiError,
        id: &str,
        action: &str,
        data: &Value,
        session: u64,
        local_status: Option<&str>,
    ) -> Result<Value, String> {
        if self.sync.get_session_generation() != session {
            return Err(self.mark_sync_error("Session changed. Please try again."));
        }
        if !err.is_retryable() {
            return Err(self.mark_sync_error(reject_message(&err)));
        }
        match self.sync.add_to_sync_queue(id, action, data, Some(session)) {
            Ok(item) => {
                if let Some(status) = local_status {
                    set_local_status(&mut self.deliveries, id, status);
                }
                upsert_queue_item(&mut self.deliveries.sync_queue, &item);
                self.deliveries.sync_status = "idle".to_string();
                self.deliveries.sync_error = None;
                Ok(json!({ "queued": true, "queueItem": item }))
            }
            Err(storage_error) => Err(self.mark_sync_error(format!(
                "Could not save offline. Please try again: {storage_error}"
            ))),
        }
    }

    fn mark_sync_error(&mut self, message: impl Into<String>) -> String {
        let message = message.into();
        self.deliveries.sync_status = "error".to_string();
        self.deliveries.sync_error = Some(message.clone());
        message
    }

    fn mark_load_error(&mut self, message: String) -> Result<(), String> {
        self.deliveries.loading = false;
        self.deliveries.error = Some(message.clone());
        Err(message)
    }
}

fn read_today(
    api: &ApiClient,
    sync: &OfflineSync,
    driver_id: &str,
) -> Result<(Vec<Value>, Value, Vec<Value>), String> {
    let response = driver::get_today_deliveries(api, driver_id)
        .map_err(|err| load_error(&err, "Failed to load deliveries"))?;
    let (raw, meta) = parse_delivery_response(&response);
    let deliveries: Vec<Value> = raw.into_iter().map(attach_display_status).collect();
    let queue = sync
        .get_sync_queue()
        .map_err(|_| "Failed to load deliveries".to_string())?;
    let pending: Vec<Value> = queue
        .iter()
        .filter(|item| item.get("status").and_then(Value::as_str) != Some("synced"))
        .cloned()
        .collect();
    let mut view = DeliveriesState::initial();
    view.deliveries = deliveries;
    apply_queue(&mut view, &pending);
    let meta = serde_json::to_value(&meta).unwrap_or(Value::Null);
    Ok((view.deliveries, meta, queue))
}

fn read_all(api: &ApiClient, driver_id: &str) -> Result<(Vec<Value>, Value), String> {
    let response = driver::get_driver_deliveries(api, driver_id)
        .map_err(|err| load_error(&err, "Failed to load deliveries"))?;
    let (raw, meta) = parse_delivery_response(&response);
    let deliveries = raw.into_iter().map(attach_display_status).collect();
    let meta = serde_json::to_value(&meta).unwrap_or(Value::Null);
    Ok((deliveries, meta))
}

fn read_history(
    api: &ApiClient,
    driver_id: &str,
    date_from: Option<&str>,
    date_to: Option<&str>,
) -> Result<Vec<Value>, String> {
    let response = driver::get_delivery_history(api, driver_id, date_from, date_to)
        .map_err(|err| load_error(&err, "Failed to load history"))?;
    let (raw, _) = parse_delivery_response(&response);
    Ok(raw)
}

fn completion_body(
    proof: &Value,
    photo_url: Option<&str>,
    bag_id: Option<&str>,
    location: Option<&Value>,
) -> Value {
    let mut body = json!({
        "status": "delivered",
        "proof": proof,
    });
    if let Some(photo_url) = photo_url.filter(|value| !value.is_empty()) {
        body["photoUrl"] = Value::String(photo_url.to_string());
    }
    if let Some(bag_id) = bag_id.filter(|value| !value.is_empty()) {
        body["bagId"] = Value::String(bag_id.to_string());
    }
    if let Some(location) = location.filter(|value| js_truthy(value)) {
        body["location"] = location.clone();
    }
    body
}

fn status_body(status: &str, proof: Option<&Value>) -> Value {
    let mut body = json!({ "status": status });
    if let Some(proof) = proof {
        body["proof"] = proof.clone();
    }
    body
}

fn return_body(bag_id: &str, notes: &str, photo_url: Option<&str>) -> Value {
    let mut body = json!({
        "bagId": bag_id,
        "notes": notes,
    });
    if let Some(photo_url) = photo_url {
        body["photoUrl"] = Value::String(photo_url.to_string());
    }
    body
}

fn apply_queue(state: &mut DeliveriesState, queue: &[Value]) {
    for item in queue {
        if queue_item_skipped(item) {
            continue;
        }
        let action = item.get("action").and_then(Value::as_str).unwrap_or("");
        let delivery_id = item.get("deliveryId").and_then(Value::as_str).unwrap_or("");
        if action == "completeDelivery" || action == "completeDeliveryWithPhoto" {
            set_local_status(state, delivery_id, "delivered");
        } else if action == "updateStatus" {
            if let Some(status) = item.get("data").and_then(|data| data.get("status")) {
                set_local_status(state, delivery_id, &status_text(status));
            }
        }
    }
}

fn queue_item_skipped(item: &Value) -> bool {
    item.get("retryable") == Some(&Value::Bool(false))
        && item.get("status").and_then(Value::as_str) != Some("synced")
}

fn set_local_status(state: &mut DeliveriesState, id: &str, status: &str) {
    update_list_status(&mut state.deliveries, id, status);
    update_list_status(&mut state.all_deliveries, id, status);
    update_list_status(&mut state.history, id, status);
}

fn update_list_status(list: &mut [Value], id: &str, status: &str) {
    let Some(index) = list
        .iter()
        .position(|delivery| delivery_matches(delivery, id))
    else {
        return;
    };
    let mut next = std::mem::replace(&mut list[index], Value::Null);
    if let Value::Object(map) = &mut next {
        map.insert("status".to_string(), Value::String(status.to_string()));
    }
    list[index] = attach_display_status(next);
}

fn delivery_matches(delivery: &Value, id: &str) -> bool {
    matches!(delivery.get("_id").and_then(Value::as_str), Some(value) if value == id)
        || matches!(delivery.get("id").and_then(Value::as_str), Some(value) if value == id)
}

fn upsert_queue_item(queue: &mut Vec<Value>, item: &Value) {
    let id = item.get("id");
    queue.retain(|existing| existing.get("id") != id);
    queue.push(item.clone());
}

fn status_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// `error.response?.data?.message || fallback`. Network errors have no status.
/// The client's own "Request failed with status N" is not a server message.
fn load_error(err: &ApiError, fallback: &str) -> String {
    if err.status.is_some()
        && !err.message.is_empty()
        && !err.message.starts_with("Request failed with status ")
    {
        err.message.clone()
    } else {
        fallback.to_string()
    }
}

fn reject_message(err: &ApiError) -> String {
    if err.message.is_empty() {
        "Request rejected".to_string()
    } else {
        err.message.clone()
    }
}

fn sync_error_text(err: &SyncError) -> String {
    let text = err.to_string();
    if text.is_empty() {
        "Failed to sync".to_string()
    } else {
        text
    }
}

fn blank_to_none(value: Option<&str>) -> Option<String> {
    value.filter(|text| !text.is_empty()).map(str::to_string)
}

fn next_notification_id() -> String {
    let seq = NOTIFICATION_SEQ.fetch_add(1, Ordering::Relaxed) & 0xFF_FFFF;
    format!("{}-{:06x}", crate::domain::unix_ms_now(), seq)
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().map(|number| number != 0.0).unwrap_or(true),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{ScriptedTransport, DEFAULT_API_BASE_URL};
    use crate::storage::MemoryStore;
    use serde_json::json;

    fn harness() -> (
        AppStore,
        ScriptedTransport,
        Arc<OfflineSync>,
        Arc<MemoryStore>,
    ) {
        let storage = Arc::new(MemoryStore::new());
        let transport = ScriptedTransport::new();
        let api = Arc::new(ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            storage.clone(),
        ));
        let sync = Arc::new(OfflineSync::new(storage.clone(), Arc::clone(&api)));
        let store = AppStore::new(api, Arc::clone(&sync));
        (store, transport, sync, storage)
    }

    fn json_body(request: &crate::api::RecordedRequest) -> Value {
        serde_json::from_slice(request.body.as_ref().unwrap()).unwrap()
    }

    #[test]
    fn complete_delivery_posts_status_proof_bag_and_location() {
        let (mut store, transport, sync, _) = harness();
        store.deliveries.deliveries =
            vec![json!({"_id": "a", "status": "assigned", "customer": "Ada"})];
        store.deliveries.all_deliveries = vec![json!({"id": "a", "status": "assigned"})];
        store.deliveries.history = vec![json!({"_id": "a", "status": "assigned"})];
        transport.enqueue(200, br#"{"success":true}"#);
        let proof = json!({"verified": true});
        let location = json!({"lat": 25, "lng": 55});
        let result = store
            .complete_delivery("a", &proof, None, Some("BAG_0042"), Some(&location))
            .unwrap();
        assert_eq!(result, json!({"success": true}));
        let request = &transport.requests()[0];
        assert_eq!(request.method, "POST");
        assert!(request.url.ends_with("/deliveries/a/complete"));
        assert_eq!(
            json_body(request),
            json!({
                "status": "delivered",
                "proof": {"verified": true},
                "bagId": "BAG_0042",
                "location": {"lat": 25, "lng": 55}
            })
        );
        assert_eq!(store.deliveries.deliveries[0]["status"], "delivered");
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "delivered");
        assert_eq!(store.deliveries.deliveries[0]["customer"], "Ada");
        assert_eq!(
            store.deliveries.all_deliveries[0]["displayStatus"],
            "delivered"
        );
        assert_eq!(store.deliveries.history[0]["displayStatus"], "delivered");
        assert_eq!(store.deliveries.sync_status, "idle");
        assert!(store.deliveries.sync_error.is_none());
        assert!(store.deliveries.sync_queue.is_empty());
        assert!(sync.get_sync_queue().unwrap().is_empty());
    }

    #[test]
    fn network_failure_queues_completion_then_process_marks_synced() {
        let (mut store, transport, sync, _) = harness();
        store.deliveries.deliveries =
            vec![json!({"_id": "a", "status": "assigned", "displayStatus": "pending"})];
        transport.enqueue_network_error();
        transport.enqueue(200, b"{}");
        let queued = store
            .complete_delivery("a", &json!({}), None, None, None)
            .unwrap();
        assert_eq!(queued["queued"], true);
        assert_eq!(queued["queueItem"]["status"], "pending");
        assert_eq!(queued["queueItem"]["action"], "completeDelivery");
        assert_eq!(store.deliveries.sync_queue[0]["status"], "pending");
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "pending");
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "delivered");
        assert_eq!(store.deliveries.sync_status, "idle");

        let processed = store.process_sync_queue().unwrap();
        assert_eq!(processed[0]["status"], "synced");
        assert_eq!(store.deliveries.sync_queue[0]["status"], "synced");
        assert!(sync.get_sync_queue().unwrap().is_empty());
        assert_eq!(store.deliveries.sync_status, "idle");
        assert!(store.deliveries.sync_error.is_none());
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "delivered");
        let requests = transport.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests[1].url.ends_with("/deliveries/a/complete"));
        assert_eq!(
            json_body(&requests[1]),
            json!({"status": "delivered", "proof": {}})
        );
    }

    #[test]
    fn process_sync_queue_keeps_failed_items_in_state() {
        let (mut store, transport, sync, _) = harness();
        store.deliveries.deliveries =
            vec![json!({"_id": "a", "status": "assigned", "displayStatus": "pending"})];
        transport.enqueue_network_error();
        store
            .complete_delivery("a", &json!({}), None, None, None)
            .unwrap();
        transport.enqueue_network_error();
        let queue = store.process_sync_queue().unwrap();
        assert_eq!(queue[0]["status"], "failed");
        assert_eq!(store.deliveries.sync_queue[0]["status"], "failed");
        assert_eq!(store.deliveries.sync_status, "error");
        assert_eq!(
            store.deliveries.sync_error.as_deref(),
            Some("Some saved actions could not be synced. Pull to refresh to retry.")
        );
        assert_eq!(sync.get_sync_queue().unwrap()[0]["status"], "failed");
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "delivered");
    }

    #[test]
    fn non_retryable_400_does_not_queue() {
        let (mut store, transport, sync, _) = harness();
        store.deliveries.deliveries =
            vec![json!({"_id": "a", "status": "assigned", "displayStatus": "pending"})];
        transport.enqueue(400, br#"{"message":"Rejected"}"#);
        let err = store
            .complete_delivery("a", &json!({}), None, None, None)
            .unwrap_err();
        assert_eq!(err, "Rejected");
        assert!(store.deliveries.sync_queue.is_empty());
        assert!(sync.get_sync_queue().unwrap().is_empty());
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "pending");
        assert_eq!(store.deliveries.sync_status, "error");
        assert_eq!(store.deliveries.sync_error.as_deref(), Some("Rejected"));
    }

    #[test]
    fn http_500_queues_completion() {
        let (mut store, transport, sync, _) = harness();
        transport.enqueue(500, br#"{"message":"upstream"}"#);
        let queued = store
            .complete_delivery("a", &json!({}), None, None, None)
            .unwrap();
        assert_eq!(queued["queued"], true);
        assert_eq!(queued["queueItem"]["status"], "pending");
        assert_eq!(store.deliveries.sync_queue.len(), 1);
        assert_eq!(sync.get_sync_queue().unwrap().len(), 1);
        assert_eq!(store.deliveries.sync_status, "idle");
        assert!(store.deliveries.sync_error.is_none());
    }

    #[test]
    fn fetch_applies_unsynced_completion_as_delivered() {
        let (mut store, transport, sync, _) = harness();
        store.deliveries.all_deliveries = vec![json!({"_id": "keep"})];
        sync.add_to_sync_queue(
            "a",
            "completeDelivery",
            &json!({"status": "delivered", "proof": {}}),
            None,
        )
        .unwrap();
        transport.enqueue(
            200,
            br#"{"data":{"deliveries":[{"_id":"a","status":"assigned","customer":"Ada"}]}}"#,
        );
        store.fetch_driver_deliveries("driver").unwrap();
        assert_eq!(store.deliveries.deliveries[0]["status"], "delivered");
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "delivered");
        assert_eq!(store.deliveries.deliveries[0]["customer"], "Ada");
        assert_eq!(store.deliveries.sync_queue.len(), 1);
        assert_eq!(store.deliveries.all_deliveries[0]["_id"], "keep");
        assert!(store.deliveries.meta.is_some());
        assert!(!store.deliveries.loading);
        assert!(store.deliveries.error.is_none());
        assert!(transport.requests()[0]
            .url
            .ends_with("/deliveries/driver/today"));
    }

    #[test]
    fn fetch_network_error_uses_fallback_message() {
        let (mut store, transport, _, _) = harness();
        // Today falls back to GET /deliveries after any first-route failure.
        transport.enqueue_network_error();
        transport.enqueue_network_error();
        let err = store.fetch_driver_deliveries("driver").unwrap_err();
        assert_eq!(err, "Failed to load deliveries");
        assert_eq!(
            store.deliveries.error.as_deref(),
            Some("Failed to load deliveries")
        );
        assert!(!store.deliveries.loading);
        assert!(store.deliveries.sync_error.is_none());
    }

    #[test]
    fn fetch_all_deliveries_keeps_today_list() {
        let (mut store, transport, _, _) = harness();
        store.deliveries.deliveries = vec![json!({"_id": "today"})];
        transport.enqueue(200, br#"{"deliveries":[{"_id":"all","status":"done"}]}"#);
        store.fetch_all_deliveries("driver").unwrap();
        assert_eq!(store.deliveries.deliveries[0]["_id"], "today");
        assert_eq!(store.deliveries.all_deliveries[0]["_id"], "all");
        assert_eq!(
            store.deliveries.all_deliveries[0]["displayStatus"],
            "delivered"
        );
        assert!(store.deliveries.all_deliveries[0].get("status").is_some());
        assert!(store.deliveries.meta.is_some());
        assert!(!store.deliveries.loading);
    }

    #[test]
    fn fetch_history_keeps_raw_deliveries() {
        let (mut store, transport, _, _) = harness();
        transport.enqueue(
            200,
            br#"{"data":{"deliveries":[{"_id":"a","status":"delivered"}]}}"#,
        );
        store
            .fetch_delivery_history("driver", Some("2026-10-01"), Some("2026-10-31"))
            .unwrap();
        assert!(store.deliveries.history[0].get("displayStatus").is_none());
        assert_eq!(store.deliveries.history[0]["status"], "delivered");
        assert_eq!(store.deliveries.history[0]["_id"], "a");
        let url = &transport.requests()[0].url;
        assert!(url.contains("driverId=driver"));
        assert!(url.contains("status=delivered"));
        assert!(url.contains("dateFrom=2026-10-01"));
        assert!(url.contains("dateTo=2026-10-31"));
        assert!(!store.deliveries.loading);
    }

    #[test]
    fn update_status_omits_absent_proof_and_sets_local_status() {
        let (mut store, transport, _, _) = harness();
        store.deliveries.deliveries =
            vec![json!({"_id": "a", "status": "assigned", "displayStatus": "pending"})];
        transport.enqueue(200, br#"{"ok":true}"#);
        let result = store
            .update_delivery_status("a", "cancelled", None)
            .unwrap();
        assert_eq!(result["ok"], true);
        let request = &transport.requests()[0];
        assert_eq!(request.method, "PUT");
        assert!(request.url.ends_with("/deliveries/a/status"));
        assert_eq!(json_body(request), json!({"status": "cancelled"}));
        assert_eq!(store.deliveries.deliveries[0]["status"], "cancelled");
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "cancelled");
        assert_eq!(store.deliveries.sync_status, "idle");
    }

    #[test]
    fn return_bag_queues_without_changing_delivery_status() {
        let (mut store, transport, sync, _) = harness();
        store.deliveries.deliveries =
            vec![json!({"_id": "a", "status": "assigned", "displayStatus": "pending"})];
        transport.enqueue_network_error();
        let queued = store.return_bag("BAG_0042", None, None).unwrap();
        assert_eq!(queued["queued"], true);
        assert_eq!(queued["queueItem"]["action"], "returnBag");
        assert_eq!(queued["queueItem"]["data"]["notes"], "");
        assert!(queued["queueItem"]["data"].get("photoUrl").is_none());
        assert_eq!(queued["queueItem"]["data"]["bagId"], "BAG-0042");
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "pending");
        assert_eq!(store.deliveries.deliveries[0]["status"], "assigned");
        assert_eq!(store.deliveries.sync_status, "idle");
        assert_eq!(sync.get_sync_queue().unwrap().len(), 1);
    }

    #[test]
    fn record_queued_action_replaces_by_id_and_skips_non_retryable() {
        let (mut store, _, _, _) = harness();
        store.deliveries.deliveries = vec![
            json!({"_id": "a", "status": "assigned", "displayStatus": "pending"}),
            json!({"_id": "b", "status": "assigned", "displayStatus": "pending"}),
        ];
        store.record_queued_action(&json!({
            "id": "q1",
            "deliveryId": "a",
            "action": "updateStatus",
            "status": "pending",
            "data": {"status": "cancelled"}
        }));
        store.record_queued_action(&json!({
            "id": "q1",
            "deliveryId": "a",
            "action": "updateStatus",
            "status": "pending",
            "data": {"status": "pending"}
        }));
        assert_eq!(store.deliveries.sync_queue.len(), 1);
        assert_eq!(store.deliveries.deliveries[0]["status"], "pending");
        assert_eq!(store.deliveries.deliveries[0]["displayStatus"], "pending");
        store.record_queued_action(&json!({
            "id": "q2",
            "deliveryId": "b",
            "action": "completeDelivery",
            "status": "failed",
            "retryable": false,
            "data": {}
        }));
        assert_eq!(store.deliveries.sync_queue.len(), 2);
        assert_eq!(store.deliveries.deliveries[1]["displayStatus"], "pending");
    }

    #[test]
    fn notification_second_add_does_not_clear_read() {
        let (mut store, _, _, _) = harness();
        store.add_notification(
            Some("one"),
            Some("Assigned"),
            Some("body"),
            Some("delivery_created"),
            Some("a"),
            true,
        );
        store.add_notification(
            Some("one"),
            Some("Other"),
            Some("nope"),
            Some("other"),
            Some("b"),
            false,
        );
        assert_eq!(store.notifications.items.len(), 1);
        assert!(store.notifications.items[0].read);
        assert_eq!(store.notifications.items[0].title, "Assigned");
        assert_eq!(store.notifications.items[0].body, "body");
        assert_eq!(
            store.notifications.items[0].type_name.as_deref(),
            Some("delivery_created")
        );
        assert_eq!(
            store.notifications.items[0].delivery_id.as_deref(),
            Some("a")
        );
        assert!(store.notifications.items[0].received_at > 0);
        store.add_notification(Some("two"), None, None, None, None, false);
        assert_eq!(store.notifications.items[0].id, "two");
        assert!(!store.notifications.items[0].read);
        assert_eq!(store.notifications.items[0].title, "Notification");
        store.mark_one_read("two");
        assert!(store.notifications.items[0].read);
        store.add_notification(Some("three"), None, None, Some(""), None, false);
        store.mark_all_read();
        assert!(store.notifications.items.iter().all(|item| item.read));
        assert!(store.notifications.items[0].type_name.is_none());
    }

    #[test]
    fn notifications_cap_at_30() {
        let (mut store, _, _, _) = harness();
        for index in 0..35 {
            let id = index.to_string();
            store.add_notification(Some(&id), None, None, None, None, false);
        }
        assert_eq!(store.notifications.items.len(), 30);
        assert_eq!(store.notifications.items[0].id, "34");
        assert_eq!(store.notifications.items[29].id, "5");
    }

    #[test]
    fn session_reset_clears_deliveries_and_notifications() {
        let (mut store, _, _, _) = harness();
        store.deliveries.deliveries = vec![json!({"_id": "a"})];
        store.deliveries.error = Some("load".to_string());
        store.deliveries.sync_error = Some("sync".to_string());
        store.deliveries.sync_queue = vec![json!({"id": "q"})];
        store.set_show_today_only(false);
        store.toggle_show_today_only();
        assert!(store.deliveries.show_today_only);
        store.toggle_show_today_only();
        assert!(!store.deliveries.show_today_only);
        store.mark_delivery_completed("a");
        store.mark_delivery_completed("a");
        store.mark_delivery_completed("b");
        assert_eq!(
            store.deliveries.completed_deliveries,
            vec!["a".to_string(), "b".to_string()]
        );
        store.clear_completed_deliveries();
        assert!(store.deliveries.completed_deliveries.is_empty());
        store.mark_delivery_completed("a");
        store.clear_error();
        store.clear_sync_error();
        assert!(store.deliveries.error.is_none());
        assert!(store.deliveries.sync_error.is_none());
        store.add_notification(Some("n"), Some("Hello"), None, None, None, false);
        store.reset_session();
        assert!(store.deliveries.deliveries.is_empty());
        assert!(store.deliveries.all_deliveries.is_empty());
        assert!(store.deliveries.history.is_empty());
        assert!(store.deliveries.meta.is_none());
        assert!(!store.deliveries.loading);
        assert!(store.deliveries.error.is_none());
        assert!(store.deliveries.show_today_only);
        assert!(store.deliveries.completed_deliveries.is_empty());
        assert!(store.deliveries.sync_queue.is_empty());
        assert_eq!(store.deliveries.sync_status, "idle");
        assert!(store.deliveries.sync_error.is_none());
        assert!(store.notifications.items.is_empty());
    }
}
