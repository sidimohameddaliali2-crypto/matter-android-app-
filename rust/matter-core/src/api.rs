//! HTTP client matching `src/services/api.js`.
//!
//! A 401 clears the stored token only when it still equals the bearer captured
//! for that request. Multipart photo upload follows `fetch()`, not axios, and
//! must not run the logout handler.

use crate::storage::KeyValueStore;
use serde_json::Value;
use std::io::Read;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const DEFAULT_API_BASE_URL: &str = "https://matterapp.online/api";
pub const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);

const TOKEN_KEY: &str = "token";
const NETWORK_MESSAGE: &str = "Network error. Please check your connection.";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct ApiError {
    pub message: String,
    pub status: Option<u16>,
    pub retryable_override: Option<bool>,
}

impl ApiError {
    pub fn network(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
            retryable_override: None,
        }
    }

    pub fn http(status: u16, message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: Some(status),
            retryable_override: None,
        }
    }

    pub fn rejected(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status: None,
            retryable_override: Some(false),
        }
    }

    pub fn is_retryable(&self) -> bool {
        if self.retryable_override == Some(false) {
            return false;
        }
        let status = self.status;
        status.is_none() || status == Some(408) || status == Some(429) || status.unwrap_or(0) >= 500
    }
}

pub trait HttpTransport: Send + Sync {
    fn round_trip(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        timeout: Duration,
    ) -> Result<(u16, Vec<u8>), ApiError>;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct UreqTransport;

impl HttpTransport for UreqTransport {
    fn round_trip(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
        timeout: Duration,
    ) -> Result<(u16, Vec<u8>), ApiError> {
        let agent = ureq::AgentBuilder::new()
            .timeout(timeout)
            .timeout_connect(timeout)
            .build();
        let mut request = agent.request(method, url);
        for (name, value) in headers {
            request = request.set(name, value);
        }
        let result = match body.as_deref() {
            Some(bytes) => request.send_bytes(bytes),
            None => request.call(),
        };
        match result {
            Ok(response) => {
                let status = response.status();
                let bytes =
                    read_ureq_body(response).map_err(|_| ApiError::network(NETWORK_MESSAGE))?;
                Ok((status, bytes))
            }
            Err(ureq::Error::Status(status, response)) => {
                let bytes = read_ureq_body(response).unwrap_or_default();
                Ok((status, bytes))
            }
            Err(ureq::Error::Transport(_)) => Err(ApiError::network(NETWORK_MESSAGE)),
        }
    }
}

fn read_ureq_body(response: ureq::Response) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    response.into_reader().read_to_end(&mut buf)?;
    Ok(buf)
}

#[derive(Debug, Clone)]
pub struct Multipart {
    pub parts: Vec<MultipartPart>,
}

#[derive(Debug, Clone)]
pub enum MultipartPart {
    Text {
        name: String,
        value: String,
    },
    File {
        name: String,
        file_name: String,
        mime: String,
        bytes: Vec<u8>,
    },
}

impl Multipart {
    pub fn new() -> Self {
        Self { parts: Vec::new() }
    }

    pub fn text(mut self, name: impl Into<String>, value: impl Into<String>) -> Self {
        self.parts.push(MultipartPart::Text {
            name: name.into(),
            value: value.into(),
        });
        self
    }

    pub fn file(
        mut self,
        name: impl Into<String>,
        file_name: impl Into<String>,
        mime: impl Into<String>,
        bytes: Vec<u8>,
    ) -> Self {
        self.parts.push(MultipartPart::File {
            name: name.into(),
            file_name: file_name.into(),
            mime: mime.into(),
            bytes,
        });
        self
    }
}

impl Default for Multipart {
    fn default() -> Self {
        Self::new()
    }
}

pub struct ApiClient {
    base_url: String,
    transport: Arc<dyn HttpTransport>,
    storage: Arc<dyn KeyValueStore>,
    unauthorized_handler: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
}

impl ApiClient {
    pub fn new(
        base_url: impl Into<String>,
        transport: Arc<dyn HttpTransport>,
        storage: Arc<dyn KeyValueStore>,
    ) -> Self {
        let mut base_url = base_url.into();
        while base_url.ends_with('/') {
            base_url.pop();
        }
        Self {
            base_url,
            transport,
            storage,
            unauthorized_handler: Mutex::new(None),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn storage(&self) -> Arc<dyn KeyValueStore> {
        Arc::clone(&self.storage)
    }

    pub fn register_unauthorized_handler(&self, handler: Option<Arc<dyn Fn() + Send + Sync>>) {
        *self
            .unauthorized_handler
            .lock()
            .unwrap_or_else(|err| err.into_inner()) = handler;
    }

    pub fn get(&self, path: &str, query: &Value) -> Result<Value, ApiError> {
        self.execute("GET", path, Some(query), None, None, true)
    }

    pub fn post(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.execute("POST", path, None, Some(body), None, true)
    }

    pub fn post_with_auth(
        &self,
        path: &str,
        body: &Value,
        auth: Option<&str>,
    ) -> Result<Value, ApiError> {
        self.execute("POST", path, None, Some(body), auth, true)
    }

    pub fn put_with_auth(
        &self,
        path: &str,
        body: &Value,
        auth: Option<&str>,
    ) -> Result<Value, ApiError> {
        self.execute("PUT", path, None, Some(body), auth, true)
    }

    pub fn patch_with_auth(
        &self,
        path: &str,
        body: &Value,
        auth: Option<&str>,
    ) -> Result<Value, ApiError> {
        self.execute("PATCH", path, None, Some(body), auth, true)
    }

    pub fn put(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.execute("PUT", path, None, Some(body), None, true)
    }

    pub fn patch(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.execute("PATCH", path, None, Some(body), None, true)
    }

    pub fn delete_json(&self, path: &str, body: &Value) -> Result<Value, ApiError> {
        self.execute("DELETE", path, None, Some(body), None, true)
    }

    pub fn delete_json_with_auth(
        &self,
        path: &str,
        body: &Value,
        auth: Option<&str>,
    ) -> Result<Value, ApiError> {
        self.execute("DELETE", path, None, Some(body), auth, true)
    }

    pub fn post_multipart(
        &self,
        path: &str,
        parts: Multipart,
        session_token: Option<Option<String>>,
    ) -> Result<Value, ApiError> {
        let (status, payload) = self.exchange_multipart(path, parts, session_token)?;
        if (200..300).contains(&status) {
            return Ok(payload);
        }
        Err(error_from_payload(status, &payload, None))
    }

    /// Multipart exchange without the axios 401 logout path.
    pub(crate) fn exchange_multipart(
        &self,
        path: &str,
        parts: Multipart,
        session_token: Option<Option<String>>,
    ) -> Result<(u16, Value), ApiError> {
        let boundary = next_boundary();
        let body = encode_multipart(&parts, &boundary);
        let mut headers = vec![
            ("Accept".to_string(), "application/json".to_string()),
            (
                "Content-Type".to_string(),
                format!("multipart/form-data; boundary={boundary}"),
            ),
        ];
        if let Some(token) = multipart_bearer(self, session_token) {
            headers.push(("Authorization".to_string(), format!("Bearer {token}")));
        }
        let url = join_url(&self.base_url, path);
        let (status, bytes) = self.round_trip("POST", &url, &headers, Some(body))?;
        Ok((status, parse_response_body(&bytes)))
    }

    fn execute(
        &self,
        method: &str,
        path: &str,
        query: Option<&Value>,
        body: Option<&Value>,
        preset_auth: Option<&str>,
        logout_on_401: bool,
    ) -> Result<Value, ApiError> {
        let mut headers = vec![("Accept".to_string(), "application/json".to_string())];
        let body_bytes = match body {
            Some(value) => {
                headers.push(("Content-Type".to_string(), "application/json".to_string()));
                Some(serde_json::to_vec(value).map_err(|err| ApiError::rejected(err.to_string()))?)
            }
            None => None,
        };
        if let Some(token) = preset_auth {
            headers.push(("Authorization".to_string(), format!("Bearer {token}")));
        }
        let (headers, session_token) = self.apply_auth(headers);
        let mut url = join_url(&self.base_url, path);
        if let Some(query) = query {
            url = append_query(&url, query);
        }
        let (status, bytes) = self.round_trip(method, &url, &headers, body_bytes)?;
        let payload = parse_response_body(&bytes);
        if (200..300).contains(&status) {
            return Ok(payload);
        }
        if status == 401 && logout_on_401 {
            self.logout_if_session_matches(session_token.as_deref());
        }
        Err(error_from_payload(status, &payload, None))
    }

    fn round_trip(
        &self,
        method: &str,
        url: &str,
        headers: &[(String, String)],
        body: Option<Vec<u8>>,
    ) -> Result<(u16, Vec<u8>), ApiError> {
        match self
            .transport
            .round_trip(method, url, headers, body, TIMEOUT)
        {
            Ok(response) => Ok(response),
            Err(err) => Err(normalize_transport_error(err)),
        }
    }

    fn apply_auth(
        &self,
        mut headers: Vec<(String, String)>,
    ) -> (Vec<(String, String)>, Option<String>) {
        let stored = match self.storage.get(TOKEN_KEY) {
            Ok(Some(token)) if !token.is_empty() => Some(token),
            _ => None,
        };
        let explicit = headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value.clone());
        let session_token = if let Some(header) = explicit.as_deref() {
            let stripped = strip_bearer(header);
            if !stripped.is_empty() {
                Some(stripped)
            } else {
                stored.clone()
            }
        } else {
            stored.clone()
        };
        if explicit.is_none() {
            if let Some(token) = &stored {
                headers.push(("Authorization".to_string(), format!("Bearer {token}")));
            }
        }
        (headers, session_token)
    }

    fn logout_if_session_matches(&self, session_token: Option<&str>) {
        let Ok(Some(current)) = self.storage.get(TOKEN_KEY) else {
            return;
        };
        if current.is_empty() || session_token != Some(current.as_str()) {
            return;
        }
        if self.storage.remove(TOKEN_KEY).is_err() {
            return;
        }
        let handler = self
            .unauthorized_handler
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone();
        if let Some(handler) = handler {
            handler();
        }
    }
}

fn multipart_bearer(client: &ApiClient, session_token: Option<Option<String>>) -> Option<String> {
    match session_token {
        Some(Some(token)) if !token.is_empty() => Some(token),
        Some(_) => None,
        None => match client.storage.get(TOKEN_KEY) {
            Ok(Some(token)) if !token.is_empty() => Some(token),
            _ => None,
        },
    }
}

fn strip_bearer(value: &str) -> String {
    value.strip_prefix("Bearer ").unwrap_or(value).to_string()
}

fn normalize_transport_error(err: ApiError) -> ApiError {
    if err.status.is_some() {
        return err;
    }
    ApiError {
        message: NETWORK_MESSAGE.to_string(),
        status: None,
        retryable_override: err.retryable_override,
    }
}

fn error_from_payload(status: u16, payload: &Value, fallback: Option<&str>) -> ApiError {
    let message = payload
        .get("message")
        .and_then(|value| value.as_str())
        .filter(|text| !text.is_empty())
        .map(|text| text.to_string())
        .unwrap_or_else(|| {
            fallback
                .map(|text| text.to_string())
                .unwrap_or_else(|| format!("Request failed with status {status}"))
        });
    ApiError::http(status, message)
}

fn parse_response_body(bytes: &[u8]) -> Value {
    if bytes.is_empty() {
        return Value::Null;
    }
    serde_json::from_slice(bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(bytes).into_owned()))
}

fn join_url(base: &str, path: &str) -> String {
    if path.starts_with("http://") || path.starts_with("https://") {
        return path.to_string();
    }
    if path.starts_with('/') {
        format!("{base}{path}")
    } else {
        format!("{base}/{path}")
    }
}

fn append_query(url: &str, query: &Value) -> String {
    let Some(object) = query.as_object() else {
        return url.to_string();
    };
    let mut pairs = Vec::new();
    for (key, value) in object {
        if value.is_null() {
            continue;
        }
        let rendered = match value {
            Value::String(text) => text.clone(),
            Value::Bool(flag) => flag.to_string(),
            Value::Number(number) => number.to_string(),
            other => other.to_string(),
        };
        pairs.push(format!(
            "{}={}",
            percent_encode(key),
            percent_encode(&rendered)
        ));
    }
    if pairs.is_empty() {
        return url.to_string();
    }
    let separator = if url.contains('?') { '&' } else { '?' };
    format!("{url}{separator}{}", pairs.join("&"))
}

fn percent_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn next_boundary() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("----MatterBoundary{nanos:x}{n:x}")
}

fn encode_multipart(parts: &Multipart, boundary: &str) -> Vec<u8> {
    let mut body = Vec::new();
    for part in &parts.parts {
        body.extend_from_slice(b"--");
        body.extend_from_slice(boundary.as_bytes());
        body.extend_from_slice(b"\r\n");
        match part {
            MultipartPart::Text { name, value } => {
                let header = format!(
                    "Content-Disposition: form-data; name=\"{}\"\r\n\r\n",
                    sanitize_header(name)
                );
                body.extend_from_slice(header.as_bytes());
                body.extend_from_slice(value.as_bytes());
                body.extend_from_slice(b"\r\n");
            }
            MultipartPart::File {
                name,
                file_name,
                mime,
                bytes,
            } => {
                let header = format!(
                    "Content-Disposition: form-data; name=\"{}\"; filename=\"{}\"\r\nContent-Type: {}\r\n\r\n",
                    sanitize_header(name),
                    sanitize_header(file_name),
                    sanitize_header(mime),
                );
                body.extend_from_slice(header.as_bytes());
                body.extend_from_slice(bytes);
                body.extend_from_slice(b"\r\n");
            }
        }
    }
    body.extend_from_slice(b"--");
    body.extend_from_slice(boundary.as_bytes());
    body.extend_from_slice(b"--\r\n");
    body
}

fn sanitize_header(value: &str) -> String {
    value.replace(['"', '\\', '\r', '\n'], "_")
}

#[cfg(test)]
mod scripted {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Clone, Debug)]
    pub struct RecordedRequest {
        pub method: String,
        pub url: String,
        pub headers: Vec<(String, String)>,
        pub body: Option<Vec<u8>>,
        pub timeout: Duration,
    }

    enum ScriptedResponse {
        Http { status: u16, body: Vec<u8> },
        Error(ApiError),
    }

    struct ScriptInner {
        queue: VecDeque<ScriptedResponse>,
        requests: Vec<RecordedRequest>,
    }

    #[derive(Clone)]
    pub struct ScriptedTransport {
        inner: Arc<Mutex<ScriptInner>>,
    }

    impl ScriptedTransport {
        pub fn new() -> Self {
            Self {
                inner: Arc::new(Mutex::new(ScriptInner {
                    queue: VecDeque::new(),
                    requests: Vec::new(),
                })),
            }
        }

        pub fn enqueue(&self, status: u16, body: impl AsRef<[u8]>) {
            self.push(ScriptedResponse::Http {
                status,
                body: body.as_ref().to_vec(),
            });
        }

        pub fn enqueue_network_error(&self) {
            self.push(ScriptedResponse::Error(ApiError::network("timeout")));
        }

        pub fn enqueue_error(&self, error: ApiError) {
            self.push(ScriptedResponse::Error(error));
        }

        pub fn requests(&self) -> Vec<RecordedRequest> {
            self.lock().requests.clone()
        }

        fn push(&self, response: ScriptedResponse) {
            self.lock().queue.push_back(response);
        }

        fn lock(&self) -> std::sync::MutexGuard<'_, ScriptInner> {
            self.inner.lock().unwrap_or_else(|err| err.into_inner())
        }
    }

    impl HttpTransport for ScriptedTransport {
        fn round_trip(
            &self,
            method: &str,
            url: &str,
            headers: &[(String, String)],
            body: Option<Vec<u8>>,
            timeout: Duration,
        ) -> Result<(u16, Vec<u8>), ApiError> {
            let mut inner = self.lock();
            inner.requests.push(RecordedRequest {
                method: method.to_string(),
                url: url.to_string(),
                headers: headers.to_vec(),
                body,
                timeout,
            });
            match inner.queue.pop_front() {
                Some(ScriptedResponse::Http { status, body }) => Ok((status, body)),
                Some(ScriptedResponse::Error(error)) => Err(error),
                None => Err(ApiError::http(
                    599,
                    "scripted transport has no queued response",
                )),
            }
        }
    }

    impl Default for ScriptedTransport {
        fn default() -> Self {
            Self::new()
        }
    }
}

#[cfg(test)]
pub use scripted::{RecordedRequest, ScriptedTransport};

#[cfg(test)]
mod memory_store {
    use super::*;
    use std::collections::HashMap;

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
        fn get(&self, key: &str) -> Result<Option<String>, crate::storage::StorageError> {
            Ok(self
                .values
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .get(key)
                .cloned())
        }

        fn set(&self, key: &str, value: &str) -> Result<(), crate::storage::StorageError> {
            self.values
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .insert(key.to_string(), value.to_string());
            Ok(())
        }

        fn remove(&self, key: &str) -> Result<(), crate::storage::StorageError> {
            self.values
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .remove(key);
            Ok(())
        }

        fn multi_remove(&self, keys: &[&str]) -> Result<(), crate::storage::StorageError> {
            let mut values = self.values.lock().unwrap_or_else(|err| err.into_inner());
            for key in keys {
                values.remove(*key);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
pub use memory_store::MemoryStore;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::KeyValueStore;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn header<'a>(request: &'a RecordedRequest, name: &str) -> Option<&'a str> {
        request
            .headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn client(transport: &ScriptedTransport, store: &MemoryStore) -> ApiClient {
        ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            Arc::new(store.clone()),
        )
    }

    #[test]
    fn requests_capture_session_identity_and_bearer_header() {
        let store = MemoryStore::new();
        store.set("token", "current-token").unwrap();
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"ok":true}"#);
        let api = client(&transport, &store);
        let body = api.get("/deliveries", &Value::Null).unwrap();
        assert_eq!(body, json!({"ok": true}));
        let request = &transport.requests()[0];
        assert_eq!(request.method, "GET");
        assert_eq!(request.url, "https://matterapp.online/api/deliveries");
        assert_eq!(request.timeout, TIMEOUT);
        assert_eq!(
            header(request, "Authorization"),
            Some("Bearer current-token")
        );
        assert_eq!(
            store.get("token").unwrap().as_deref(),
            Some("current-token")
        );
    }

    #[test]
    fn replay_retains_explicitly_captured_token_instead_of_borrowing_a_new_login() {
        let store = MemoryStore::new();
        store.set("token", "new-token").unwrap();
        let transport = ScriptedTransport::new();
        transport.enqueue(401, br#"{"message":"expired"}"#);
        let calls = Arc::new(AtomicUsize::new(0));
        let api = client(&transport, &store);
        let seen = Arc::clone(&calls);
        api.register_unauthorized_handler(Some(Arc::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        })));
        let err = api
            .post_with_auth("/deliveries/a/complete", &json!({}), Some("old-token"))
            .unwrap_err();
        assert_eq!(err.status, Some(401));
        assert_eq!(err.message, "expired");
        let request = &transport.requests()[0];
        assert_eq!(header(request, "Authorization"), Some("Bearer old-token"));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(store.get("token").unwrap().as_deref(), Some("new-token"));
    }

    #[test]
    fn current_session_401_signs_out_once() {
        let store = MemoryStore::new();
        store.set("token", "current-token").unwrap();
        let transport = ScriptedTransport::new();
        transport.enqueue(401, b"{}");
        let calls = Arc::new(AtomicUsize::new(0));
        let api = client(&transport, &store);
        let seen = Arc::clone(&calls);
        api.register_unauthorized_handler(Some(Arc::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        })));
        let err = api.get("/deliveries", &Value::Null).unwrap_err();
        assert_eq!(err.status, Some(401));
        assert!(!err.is_retryable());
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(store.get("token").unwrap(), None);
    }

    #[test]
    fn network_errors_preserve_retry_classification() {
        let store = MemoryStore::new();
        store.set("token", "current-token").unwrap();
        let transport = ScriptedTransport::new();
        transport.enqueue_network_error();
        let calls = Arc::new(AtomicUsize::new(0));
        let api = client(&transport, &store);
        let seen = Arc::clone(&calls);
        api.register_unauthorized_handler(Some(Arc::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        })));
        let err = api.get("/deliveries", &Value::Null).unwrap_err();
        assert!(err.message.contains("Network error"));
        assert_eq!(err.status, None);
        assert!(err.is_retryable());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            store.get("token").unwrap().as_deref(),
            Some("current-token")
        );
    }

    #[test]
    fn http_message_prefers_json_and_classifies_retry() {
        let store = MemoryStore::new();
        let transport = ScriptedTransport::new();
        transport.enqueue(400, br#"{"message":"Rejected"}"#);
        transport.enqueue(500, b"nope");
        let api = client(&transport, &store);
        let rejected = api.post("/auth/login", &json!({})).unwrap_err();
        assert_eq!(rejected.message, "Rejected");
        assert_eq!(rejected.status, Some(400));
        assert!(!rejected.is_retryable());
        let server = api.post("/auth/login", &json!({})).unwrap_err();
        assert!(server.message.contains("500"));
        assert!(server.is_retryable());
    }

    #[test]
    fn multipart_401_does_not_log_out() {
        let store = MemoryStore::new();
        store.set("token", "current-token").unwrap();
        let transport = ScriptedTransport::new();
        transport.enqueue(401, br#"{"message":"nope"}"#);
        let calls = Arc::new(AtomicUsize::new(0));
        let api = client(&transport, &store);
        let seen = Arc::clone(&calls);
        api.register_unauthorized_handler(Some(Arc::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        })));
        let err = api
            .post_multipart(
                "/upload/delivery-photo",
                Multipart::new().text("image", "data:image/jpeg,abc"),
                None,
            )
            .unwrap_err();
        assert_eq!(err.status, Some(401));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert_eq!(
            store.get("token").unwrap().as_deref(),
            Some("current-token")
        );
        let request = &transport.requests()[0];
        assert_eq!(
            header(request, "Authorization"),
            Some("Bearer current-token")
        );
        let content_type = header(request, "Content-Type").unwrap();
        assert!(content_type.starts_with("multipart/form-data; boundary="));
    }

    #[test]
    fn empty_body_is_null_and_text_body_is_string() {
        let store = MemoryStore::new();
        let transport = ScriptedTransport::new();
        transport.enqueue(200, b"");
        transport.enqueue(200, b"not-json");
        let api = client(&transport, &store);
        assert_eq!(api.get("/auth/me", &Value::Null).unwrap(), Value::Null);
        assert_eq!(
            api.get("/auth/me", &Value::Null).unwrap(),
            Value::String("not-json".to_string())
        );
    }

    #[test]
    fn query_skips_nulls_and_percent_encodes() {
        let store = MemoryStore::new();
        let transport = ScriptedTransport::new();
        transport.enqueue(200, b"[]");
        let api = client(&transport, &store);
        api.get(
            "/deliveries",
            &json!({"driverId": "a b", "dateFrom": "2026-10-12T20:00:00.000Z", "skip": null, "limit": 5000}),
        )
        .unwrap();
        let url = &transport.requests()[0].url;
        assert!(url.contains("driverId=a%20b"));
        assert!(url.contains("dateFrom=2026-10-12T20%3A00%3A00.000Z"));
        assert!(url.contains("limit=5000"));
        assert!(!url.contains("skip="));
    }

    #[test]
    fn missing_stored_token_on_401_does_not_log_out() {
        let store = MemoryStore::new();
        let transport = ScriptedTransport::new();
        transport.enqueue(401, b"{}");
        let calls = Arc::new(AtomicUsize::new(0));
        let api = client(&transport, &store);
        let seen = Arc::clone(&calls);
        api.register_unauthorized_handler(Some(Arc::new(move || {
            seen.fetch_add(1, Ordering::SeqCst);
        })));
        let err = api.get("/auth/me", &Value::Null).unwrap_err();
        assert_eq!(err.status, Some(401));
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        assert!(header(&transport.requests()[0], "Authorization").is_none());
    }

    #[test]
    fn rejected_override_is_not_retryable() {
        let err = ApiError::rejected("no");
        assert!(!err.is_retryable());
        assert!(ApiError::http(408, "slow").is_retryable());
        assert!(ApiError::http(429, "slow").is_retryable());
        assert!(!ApiError::http(404, "missing").is_retryable());
    }
}
