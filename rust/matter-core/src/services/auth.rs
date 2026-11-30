use crate::api::{ApiClient, ApiError};
use serde_json::{json, Value};

pub fn login(api: &ApiClient, email: &str, password: &str) -> Result<Value, ApiError> {
    api.post(
        "/auth/login",
        &json!({ "email": email, "password": password }),
    )
}

pub fn get_me(api: &ApiClient) -> Result<Value, ApiError> {
    api.get("/auth/me", &Value::Null)
}

pub fn update_profile(api: &ApiClient, profile_data: &Value) -> Result<Value, ApiError> {
    api.put("/auth/profile", profile_data)
}

pub fn change_password(api: &ApiClient, password_data: &Value) -> Result<Value, ApiError> {
    api.put("/auth/change-password", password_data)
}

pub fn logout() {}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{ApiClient, MemoryStore, ScriptedTransport, DEFAULT_API_BASE_URL};
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn change_password_uses_change_password_route() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"ok":true}"#);
        let api = ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            Arc::new(MemoryStore::new()),
        );
        let body = json!({"currentPassword": "a", "newPassword": "b"});
        let response = change_password(&api, &body).unwrap();
        assert_eq!(response, json!({"ok": true}));
        let request = &transport.requests()[0];
        assert_eq!(request.method, "PUT");
        assert_eq!(
            request.url,
            "https://matterapp.online/api/auth/change-password"
        );
        assert_eq!(
            serde_json::from_slice::<Value>(request.body.as_ref().unwrap()).unwrap(),
            body
        );
    }
}
