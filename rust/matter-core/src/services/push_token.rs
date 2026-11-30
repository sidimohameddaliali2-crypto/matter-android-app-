use crate::api::ApiClient;
use serde_json::json;

pub fn register_push_token(
    api: &ApiClient,
    token: &str,
    platform: &str,
    session_token: Option<&str>,
) {
    if token.is_empty() {
        return;
    }
    let body = json!({ "token": token, "platform": platform });
    // Registration must never fail login or logout.
    let _ignored = match session_token {
        Some(session) => api.post_with_auth("/auth/push-token", &body, Some(session)),
        None => api.post("/auth/push-token", &body),
    };
}

pub fn unregister_push_token(api: &ApiClient, token: &str, session_token: Option<&str>) {
    if token.is_empty() {
        return;
    }
    let body = json!({ "token": token });
    let _ignored = match session_token {
        Some(session) => api.delete_json_with_auth("/auth/push-token", &body, Some(session)),
        None => api.delete_json("/auth/push-token", &body),
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{ApiClient, MemoryStore, ScriptedTransport, DEFAULT_API_BASE_URL};
    use crate::storage::KeyValueStore;
    use serde_json::json;
    use std::sync::Arc;

    fn header<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
        headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    #[test]
    fn explicit_session_bearer_is_not_replaced_and_errors_are_swallowed() {
        let store = MemoryStore::new();
        store.set("token", "stored-token").unwrap();
        let transport = ScriptedTransport::new();
        transport.enqueue_network_error();
        transport.enqueue(204, b"");
        let api = ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            Arc::new(store.clone()),
        );
        register_push_token(&api, "", "android", Some("session-token"));
        assert!(transport.requests().is_empty());
        register_push_token(
            &api,
            "ExponentPushToken[abc]",
            "android",
            Some("session-token"),
        );
        unregister_push_token(&api, "ExponentPushToken[abc]", Some("session-token"));
        let requests = transport.requests();
        assert_eq!(requests[0].method, "POST");
        assert!(requests[0].url.ends_with("/auth/push-token"));
        assert_eq!(
            header(&requests[0].headers, "Authorization"),
            Some("Bearer session-token")
        );
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(requests[0].body.as_ref().unwrap())
                .unwrap(),
            json!({"token": "ExponentPushToken[abc]", "platform": "android"})
        );
        assert_eq!(requests[1].method, "DELETE");
        assert_eq!(
            header(&requests[1].headers, "Authorization"),
            Some("Bearer session-token")
        );
        assert_eq!(store.get("token").unwrap().as_deref(), Some("stored-token"));
    }
}
