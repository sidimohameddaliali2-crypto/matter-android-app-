//! Session port of `AuthContext.js`.
//! Push registration is invoked by the app layer. This crate cannot ask Android
//! for a device token, so `check_auth` and `login` do not register one.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::api::{ApiClient, ApiError};
use crate::offline_sync::OfflineSync;
use crate::services::auth as auth_api;
use crate::services::push_token;
use crate::storage::KeyValueStore;

const TOKEN_KEY: &str = "token";
const AUTH_SESSION_KEY: &str = "authSession";
const PUSH_TOKEN_KEY: &str = "pushToken";

#[derive(Clone, Debug)]
pub struct Session {
    pub user: Option<Value>,
    pub driver_profile: Option<Value>,
    pub loading: bool,
}

#[derive(Clone, Debug)]
pub struct AuthOutcome {
    pub session: Session,
    /// Caller should `AppStore::reset_session` when true (login success, logout, 401 check).
    pub reset_store: bool,
}

struct AuthState {
    user: Option<Value>,
    driver_profile: Option<Value>,
    loading: bool,
}

enum CacheRead {
    Invalid,
    Ready(Option<Value>),
}

pub struct AuthSession {
    storage: Arc<dyn KeyValueStore>,
    api: Arc<ApiClient>,
    sync: Arc<OfflineSync>,
    version: AtomicU64,
    logging_out: AtomicBool,
    state: Mutex<AuthState>,
}

impl AuthSession {
    pub fn new(
        storage: Arc<dyn KeyValueStore>,
        api: Arc<ApiClient>,
        sync: Arc<OfflineSync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            storage,
            api,
            sync,
            version: AtomicU64::new(0),
            logging_out: AtomicBool::new(false),
            state: Mutex::new(AuthState {
                user: None,
                driver_profile: None,
                loading: true,
            }),
        })
    }

    pub fn install_unauthorized_handler(self: &Arc<Self>) {
        let session = Arc::clone(self);
        self.api
            .register_unauthorized_handler(Some(Arc::new(move || {
                session.logout();
            })));
    }

    pub fn snapshot(&self) -> Session {
        let state = self.lock();
        Session {
            user: state.user.clone(),
            driver_profile: state.driver_profile.clone(),
            loading: state.loading,
        }
    }

    pub fn check_auth(&self) -> AuthOutcome {
        let version = self.version.load(Ordering::SeqCst);
        let token = match self.storage.get(TOKEN_KEY) {
            Ok(Some(token)) if !token.is_empty() => token,
            Ok(_) => {
                self.set_loading(false);
                return self.outcome(false);
            }
            Err(_) => {
                self.set_loading(false);
                return self.outcome(false);
            }
        };
        let cached = match self.read_auth_cache(&token) {
            CacheRead::Invalid => {
                self.set_loading(false);
                return self.outcome(false);
            }
            CacheRead::Ready(value) => value,
        };
        let body = match auth_api::get_me(&self.api) {
            Ok(body) => body,
            Err(err) => {
                if self.version_changed(version) {
                    self.set_loading(false);
                    return self.outcome(false);
                }
                if err.status == Some(401) {
                    return self.clear_unauthorized_session();
                }
                return self.restore_cached(cached.as_ref());
            }
        };
        if self.version_changed(version) {
            self.set_loading(false);
            return self.outcome(false);
        }
        let user_data = unwrap_data_object(&body);
        let Some(user) = user_data
            .get("user")
            .filter(|user| js_truthy(user))
            .cloned()
        else {
            return self.restore_cached(cached.as_ref());
        };
        let account = account_id(&user);
        if self.sync.configure_account(account.as_deref()).is_err() {
            return self.restore_cached(cached.as_ref());
        }
        let record = session_record(&token, user_data);
        if let Ok(text) = serde_json::to_string(&record) {
            let _ = self.storage.set(AUTH_SESSION_KEY, &text);
        }
        self.set_session(Some(user), profile_from(user_data));
        self.outcome(false)
    }

    pub fn login(&self, email: &str, password: &str) -> Result<AuthOutcome, ApiError> {
        let response = auth_api::login(&self.api, email, password)?;
        let user_data = unwrap_data_object(&response);
        let token = user_data
            .get("token")
            .and_then(Value::as_str)
            .filter(|token| !token.is_empty())
            .map(str::to_string);
        let user = user_data
            .get("user")
            .filter(|user| js_truthy(user))
            .cloned();
        let account = user.as_ref().and_then(account_id);
        let (Some(token), Some(user), Some(account)) = (token, user, account) else {
            return Err(ApiError::rejected("Login response is incomplete"));
        };
        self.version.fetch_add(1, Ordering::SeqCst);
        self.storage
            .set(TOKEN_KEY, &token)
            .map_err(|err| ApiError::rejected(err.to_string()))?;
        let mut session = serde_json::json!({
            "token": &token,
            "user": &user,
        });
        if let Some(profile) = user_data.get("driverProfile") {
            session["driverProfile"] = profile.clone();
        }
        let text =
            serde_json::to_string(&session).map_err(|err| ApiError::rejected(err.to_string()))?;
        self.storage
            .set(AUTH_SESSION_KEY, &text)
            .map_err(|err| ApiError::rejected(err.to_string()))?;
        self.sync
            .configure_account(Some(&account))
            .map_err(|err| ApiError::rejected(err.to_string()))?;
        let profile = profile_from(user_data);
        self.set_session(Some(user), profile);
        Ok(self.outcome(true))
    }

    pub fn logout(&self) -> AuthOutcome {
        // Re-entry from unregister's 401 must not bump the version or clear twice.
        if self.logging_out.swap(true, Ordering::SeqCst) {
            return self.outcome(false);
        }
        let outcome = self.logout_inner();
        self.logging_out.store(false, Ordering::SeqCst);
        outcome
    }

    pub fn register_push_notifications(
        &self,
        session_token: &str,
        device_token: Option<&str>,
        platform: &str,
    ) {
        let Some(device_token) = device_token.filter(|token| !token.is_empty()) else {
            return;
        };
        let Ok(Some(stored)) = self.storage.get(TOKEN_KEY) else {
            return;
        };
        if stored != session_token {
            return;
        }
        push_token::register_push_token(&self.api, device_token, platform, Some(session_token));
        if self.storage.get(TOKEN_KEY).ok().flatten().as_deref() == Some(session_token) {
            let _ = self.storage.set(PUSH_TOKEN_KEY, device_token);
        }
    }

    fn logout_inner(&self) -> AuthOutcome {
        self.version.fetch_add(1, Ordering::SeqCst);
        let version = self.version.load(Ordering::SeqCst);
        let session_token = self.read_nonempty(TOKEN_KEY);
        let push_token = self.read_nonempty(PUSH_TOKEN_KEY);
        if self.version_changed(version) {
            return self.outcome(false);
        }
        let _ = self.sync.configure_account(None);
        let _ = self
            .storage
            .multi_remove(&[TOKEN_KEY, AUTH_SESSION_KEY, PUSH_TOKEN_KEY]);
        self.set_session(None, None);
        if let Some(push) = push_token.as_deref() {
            push_token::unregister_push_token(&self.api, push, session_token.as_deref());
        }
        auth_api::logout();
        self.outcome(true)
    }

    fn clear_unauthorized_session(&self) -> AuthOutcome {
        let _ = self.storage.multi_remove(&[TOKEN_KEY, AUTH_SESSION_KEY]);
        let _ = self.sync.configure_account(None);
        self.set_session(None, None);
        self.outcome(true)
    }

    fn restore_cached(&self, cached: Option<&Value>) -> AuthOutcome {
        if let Some(cached) = cached {
            if let Some(user) = cached.get("user").filter(|user| js_truthy(user)) {
                let account = account_id(user);
                let _ = self.sync.configure_account(account.as_deref());
                self.set_session(Some(user.clone()), profile_from(cached));
                return self.outcome(false);
            }
        }
        self.set_loading(false);
        self.outcome(false)
    }

    fn read_auth_cache(&self, token: &str) -> CacheRead {
        match self.storage.get(AUTH_SESSION_KEY) {
            Ok(None) => CacheRead::Ready(None),
            Ok(Some(raw)) => match serde_json::from_str::<Value>(&raw) {
                Ok(value) => {
                    if value.get("token").and_then(Value::as_str) == Some(token) {
                        CacheRead::Ready(Some(value))
                    } else {
                        CacheRead::Ready(None)
                    }
                }
                Err(_) => CacheRead::Invalid,
            },
            Err(_) => CacheRead::Invalid,
        }
    }

    fn read_nonempty(&self, key: &str) -> Option<String> {
        self.storage
            .get(key)
            .ok()
            .flatten()
            .filter(|value| !value.is_empty())
    }

    fn set_session(&self, user: Option<Value>, driver_profile: Option<Value>) {
        let mut state = self.lock();
        state.user = user;
        state.driver_profile = driver_profile;
        state.loading = false;
    }

    fn set_loading(&self, loading: bool) {
        self.lock().loading = loading;
    }

    fn outcome(&self, reset_store: bool) -> AuthOutcome {
        AuthOutcome {
            session: self.snapshot(),
            reset_store,
        }
    }

    fn version_changed(&self, version: u64) -> bool {
        self.version.load(Ordering::SeqCst) != version
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, AuthState> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }
}

fn unwrap_data_object(body: &Value) -> &Value {
    match body.get("data") {
        Some(data) if data.is_object() => data,
        _ => body,
    }
}

fn session_record(token: &str, user_data: &Value) -> Value {
    let mut record = serde_json::json!({ "token": token });
    if let Some(object) = user_data.as_object() {
        for (key, value) in object {
            record[key.as_str()] = value.clone();
        }
    }
    record
}

fn profile_from(data: &Value) -> Option<Value> {
    match data.get("driverProfile") {
        Some(value) if !value.is_null() => Some(value.clone()),
        _ => None,
    }
}

/// `user.id || user._id`, stringified. Objects, bools, empty strings, and 0 are ignored.
fn account_id(user: &Value) -> Option<String> {
    scalar_id(user.get("id")).or_else(|| scalar_id(user.get("_id")))
}

fn scalar_id(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => {
            if number.as_f64() == Some(0.0) {
                None
            } else {
                Some(number.to_string())
            }
        }
        _ => None,
    }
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
    use crate::storage::{KeyValueStore, MemoryStore};
    use serde_json::json;

    fn harness() -> (
        Arc<AuthSession>,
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
        let auth = AuthSession::new(storage.clone(), api, Arc::clone(&sync));
        (auth, transport, sync, storage)
    }

    fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn json_body(request: &crate::api::RecordedRequest) -> Value {
        serde_json::from_slice(request.body.as_ref().unwrap()).unwrap()
    }

    #[test]
    fn login_persists_token_and_scopes_sync_queue() {
        let (auth, transport, sync, storage) = harness();
        transport.enqueue(
            200,
            br#"{"success":true,"data":{"token":"new-token","user":{"id":"driver-a"},"driverProfile":null}}"#,
        );
        let outcome = auth.login("a@b.c", "secret").unwrap();
        assert!(outcome.reset_store);
        assert!(!outcome.session.loading);
        assert_eq!(outcome.session.user.unwrap()["id"], "driver-a");
        assert!(outcome.session.driver_profile.is_none());
        assert_eq!(
            storage.get(TOKEN_KEY).unwrap().as_deref(),
            Some("new-token")
        );
        let session: Value =
            serde_json::from_str(&storage.get(AUTH_SESSION_KEY).unwrap().unwrap()).unwrap();
        assert_eq!(session["token"], "new-token");
        assert_eq!(session["user"]["id"], "driver-a");
        assert!(session.as_object().unwrap().contains_key("driverProfile"));
        assert!(session["driverProfile"].is_null());
        sync.add_to_sync_queue("private-a", "completeDelivery", &json!({}), None)
            .unwrap();
        let saved = storage
            .get("delivery_sync_queue:driver-a")
            .unwrap()
            .unwrap();
        let queue: Vec<Value> = serde_json::from_str(&saved).unwrap();
        assert_eq!(queue[0]["deliveryId"], "private-a");
        assert!(storage.get("delivery_sync_queue").unwrap().is_none());
        assert_eq!(transport.requests().len(), 1);
        assert!(transport.requests()[0].url.ends_with("/auth/login"));
    }

    #[test]
    fn login_incomplete_body_does_not_set_token() {
        let (auth, transport, _, storage) = harness();
        transport.enqueue(200, br#"{"success":true,"data":{"token":"new-token"}}"#);
        let err = auth.login("a@b.c", "secret").unwrap_err();
        assert_eq!(err.message, "Login response is incomplete");
        assert!(!err.is_retryable());
        assert!(storage.get(TOKEN_KEY).unwrap().is_none());
        assert!(storage.get(AUTH_SESSION_KEY).unwrap().is_none());
    }

    #[test]
    fn login_api_error_keeps_existing_token() {
        let (auth, transport, _, storage) = harness();
        storage.set(TOKEN_KEY, "old-token").unwrap();
        storage
            .set(
                AUTH_SESSION_KEY,
                r#"{"token":"old-token","user":{"id":"a"}}"#,
            )
            .unwrap();
        transport.enqueue(400, br#"{"message":"bad credentials"}"#);
        let err = auth.login("a@b.c", "secret").unwrap_err();
        assert_eq!(err.status, Some(400));
        assert_eq!(err.message, "bad credentials");
        assert_eq!(
            storage.get(TOKEN_KEY).unwrap().as_deref(),
            Some("old-token")
        );
        assert!(storage
            .get(AUTH_SESSION_KEY)
            .unwrap()
            .unwrap()
            .contains("old-token"));
        assert!(auth.snapshot().user.is_none());
    }

    #[test]
    fn check_auth_without_token_stays_logged_out() {
        let (auth, transport, _, _) = harness();
        assert!(auth.snapshot().loading);
        let outcome = auth.check_auth();
        assert!(!outcome.reset_store);
        assert!(outcome.session.user.is_none());
        assert!(!outcome.session.loading);
        assert!(transport.requests().is_empty());
    }

    #[test]
    fn check_auth_uses_nested_data_envelope() {
        let (auth, transport, sync, storage) = harness();
        storage.set(TOKEN_KEY, "test-token").unwrap();
        transport.enqueue(
            200,
            br#"{"success":true,"data":{"user":{"id":"a"},"driverProfile":{"id":"p"}}}"#,
        );
        let outcome = auth.check_auth();
        assert!(!outcome.reset_store);
        assert!(!outcome.session.loading);
        assert_eq!(outcome.session.user.unwrap()["id"], "a");
        assert_eq!(outcome.session.driver_profile.unwrap()["id"], "p");
        let session: Value =
            serde_json::from_str(&storage.get(AUTH_SESSION_KEY).unwrap().unwrap()).unwrap();
        assert_eq!(session["token"], "test-token");
        assert_eq!(session["user"]["id"], "a");
        assert_eq!(session["driverProfile"]["id"], "p");
        sync.add_to_sync_queue("x", "completeDelivery", &json!({}), None)
            .unwrap();
        assert!(storage.get("delivery_sync_queue:a").unwrap().is_some());
    }

    #[test]
    fn check_auth_401_clears_token_and_account() {
        let (auth, transport, sync, storage) = harness();
        sync.configure_account(Some("driver-a")).unwrap();
        storage.set(TOKEN_KEY, "test-token").unwrap();
        storage
            .set(
                AUTH_SESSION_KEY,
                r#"{"token":"test-token","user":{"id":"driver-a"}}"#,
            )
            .unwrap();
        storage.set(PUSH_TOKEN_KEY, "keep-me").unwrap();
        transport.enqueue(401, br#"{"message":"Unauthorized"}"#);
        let outcome = auth.check_auth();
        assert!(outcome.reset_store);
        assert!(outcome.session.user.is_none());
        assert!(outcome.session.driver_profile.is_none());
        assert!(!outcome.session.loading);
        assert!(storage.get(TOKEN_KEY).unwrap().is_none());
        assert!(storage.get(AUTH_SESSION_KEY).unwrap().is_none());
        assert_eq!(
            storage.get(PUSH_TOKEN_KEY).unwrap().as_deref(),
            Some("keep-me")
        );
        sync.add_to_sync_queue("x", "completeDelivery", &json!({}), None)
            .unwrap();
        assert!(storage.get("delivery_sync_queue").unwrap().is_some());
        assert!(storage
            .get("delivery_sync_queue:driver-a")
            .unwrap()
            .is_none());
    }

    #[test]
    fn check_auth_network_error_restores_matching_snapshot() {
        let (auth, transport, sync, storage) = harness();
        storage.set(TOKEN_KEY, "test-token").unwrap();
        storage
            .set(
                AUTH_SESSION_KEY,
                r#"{"token":"test-token","user":{"id":"driver-a"},"driverProfile":{"id":"driver-a"}}"#,
            )
            .unwrap();
        transport.enqueue_network_error();
        let outcome = auth.check_auth();
        assert!(!outcome.reset_store);
        assert_eq!(outcome.session.user.unwrap()["id"], "driver-a");
        assert_eq!(outcome.session.driver_profile.unwrap()["id"], "driver-a");
        assert_eq!(
            storage.get(TOKEN_KEY).unwrap().as_deref(),
            Some("test-token")
        );
        assert!(storage.get(AUTH_SESSION_KEY).unwrap().is_some());
        sync.add_to_sync_queue("x", "completeDelivery", &json!({}), None)
            .unwrap();
        assert!(storage
            .get("delivery_sync_queue:driver-a")
            .unwrap()
            .is_some());
    }

    #[test]
    fn check_auth_ignores_snapshot_for_different_token() {
        let (auth, transport, sync, storage) = harness();
        storage.set(TOKEN_KEY, "new-token").unwrap();
        storage
            .set(
                AUTH_SESSION_KEY,
                r#"{"token":"old-token","user":{"id":"driver-a"}}"#,
            )
            .unwrap();
        transport.enqueue_network_error();
        let outcome = auth.check_auth();
        assert!(outcome.session.user.is_none());
        assert!(!outcome.reset_store);
        assert_eq!(
            storage.get(TOKEN_KEY).unwrap().as_deref(),
            Some("new-token")
        );
        assert!(storage
            .get(AUTH_SESSION_KEY)
            .unwrap()
            .unwrap()
            .contains("old-token"));
        sync.add_to_sync_queue("x", "completeDelivery", &json!({}), None)
            .unwrap();
        assert!(storage
            .get("delivery_sync_queue:driver-a")
            .unwrap()
            .is_none());
        assert!(storage.get("delivery_sync_queue").unwrap().is_some());
    }

    #[test]
    fn check_auth_invalid_snapshot_does_not_drop_token() {
        let (auth, transport, _, storage) = harness();
        storage.set(TOKEN_KEY, "test-token").unwrap();
        storage.set(AUTH_SESSION_KEY, "{broken").unwrap();
        let outcome = auth.check_auth();
        assert!(transport.requests().is_empty());
        assert_eq!(
            storage.get(TOKEN_KEY).unwrap().as_deref(),
            Some("test-token")
        );
        assert!(outcome.session.user.is_none());
        assert!(!outcome.session.loading);
        assert!(!outcome.reset_store);
    }

    #[test]
    fn logout_removes_session_and_unregisters_push_token() {
        let (auth, transport, sync, storage) = harness();
        sync.configure_account(Some("driver-a")).unwrap();
        storage.set(TOKEN_KEY, "test-token").unwrap();
        storage
            .set(
                AUTH_SESSION_KEY,
                r#"{"token":"test-token","user":{"id":"a"}}"#,
            )
            .unwrap();
        storage
            .set(PUSH_TOKEN_KEY, "ExponentPushToken[abc]")
            .unwrap();
        transport.enqueue(204, b"");
        let outcome = auth.logout();
        assert!(outcome.reset_store);
        assert!(outcome.session.user.is_none());
        assert!(!outcome.session.loading);
        assert!(storage.get(TOKEN_KEY).unwrap().is_none());
        assert!(storage.get(AUTH_SESSION_KEY).unwrap().is_none());
        assert!(storage.get(PUSH_TOKEN_KEY).unwrap().is_none());
        let request = &transport.requests()[0];
        assert_eq!(request.method, "DELETE");
        assert!(request.url.ends_with("/auth/push-token"));
        assert_eq!(
            header(&request.headers, "Authorization"),
            Some("Bearer test-token")
        );
        assert_eq!(
            json_body(request),
            json!({"token": "ExponentPushToken[abc]"})
        );
        sync.add_to_sync_queue("x", "completeDelivery", &json!({}), None)
            .unwrap();
        assert!(storage.get("delivery_sync_queue").unwrap().is_some());
        assert!(storage
            .get("delivery_sync_queue:driver-a")
            .unwrap()
            .is_none());
    }

    #[test]
    fn logout_is_safe_to_call_twice() {
        let (auth, transport, _, storage) = harness();
        storage.set(TOKEN_KEY, "test-token").unwrap();
        storage
            .set(PUSH_TOKEN_KEY, "ExponentPushToken[abc]")
            .unwrap();
        transport.enqueue(204, b"");
        auth.logout();
        let count = transport.requests().len();
        let again = auth.logout();
        assert!(again.reset_store);
        assert!(again.session.user.is_none());
        assert_eq!(transport.requests().len(), count);
        assert!(storage.get(TOKEN_KEY).unwrap().is_none());
        assert!(storage.get(PUSH_TOKEN_KEY).unwrap().is_none());
    }

    #[test]
    fn check_auth_401_handler_does_not_recurse() {
        let (auth, transport, _, storage) = harness();
        storage.set(TOKEN_KEY, "test-token").unwrap();
        storage
            .set(
                AUTH_SESSION_KEY,
                r#"{"token":"test-token","user":{"id":"a"}}"#,
            )
            .unwrap();
        storage
            .set(PUSH_TOKEN_KEY, "ExponentPushToken[abc]")
            .unwrap();
        auth.install_unauthorized_handler();
        transport.enqueue(401, br#"{"message":"Unauthorized"}"#);
        transport.enqueue(401, br#"{"message":"Unauthorized"}"#);
        let outcome = auth.check_auth();
        assert!(outcome.session.user.is_none());
        assert!(!outcome.session.loading);
        assert!(!outcome.reset_store);
        let requests = transport.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].method, "GET");
        assert!(requests[0].url.ends_with("/auth/me"));
        assert_eq!(requests[1].method, "DELETE");
        assert!(requests[1].url.ends_with("/auth/push-token"));
        assert_eq!(
            json_body(&requests[1]),
            json!({"token": "ExponentPushToken[abc]"})
        );
        assert!(storage.get(TOKEN_KEY).unwrap().is_none());
        assert!(storage.get(AUTH_SESSION_KEY).unwrap().is_none());
        assert!(storage.get(PUSH_TOKEN_KEY).unwrap().is_none());
    }

    #[test]
    fn register_push_stores_token_only_when_session_still_matches() {
        let (auth, transport, _, storage) = harness();
        storage.set(TOKEN_KEY, "session-a").unwrap();
        transport.enqueue(200, b"{}");
        auth.register_push_notifications("session-a", Some("ExponentPushToken[abc]"), "android");
        assert_eq!(
            storage.get(PUSH_TOKEN_KEY).unwrap().as_deref(),
            Some("ExponentPushToken[abc]")
        );
        let request = &transport.requests()[0];
        assert_eq!(request.method, "POST");
        assert!(request.url.ends_with("/auth/push-token"));
        assert_eq!(
            header(&request.headers, "Authorization"),
            Some("Bearer session-a")
        );
        assert_eq!(
            json_body(request),
            json!({"token": "ExponentPushToken[abc]", "platform": "android"})
        );
        let before = transport.requests().len();
        auth.register_push_notifications("other", Some("ExponentPushToken[zzz]"), "android");
        auth.register_push_notifications("session-a", Some(""), "android");
        auth.register_push_notifications("session-a", None, "android");
        assert_eq!(transport.requests().len(), before);
        assert_eq!(
            storage.get(PUSH_TOKEN_KEY).unwrap().as_deref(),
            Some("ExponentPushToken[abc]")
        );
    }
}
