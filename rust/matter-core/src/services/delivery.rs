use crate::api::{ApiClient, ApiError, Multipart};
use crate::services::unwrap_data;
use serde_json::{json, Value};

#[derive(Debug, Clone)]
pub enum PhotoInput {
    File {
        uri: String,
        file_name: Option<String>,
        mime: Option<String>,
        bytes: Option<Vec<u8>>,
    },
    DataUrl(String),
}

impl PhotoInput {
    pub fn from_value(value: &Value) -> Result<Self, ApiError> {
        match value {
            Value::String(text) => Self::from_text(text),
            Value::Object(map) => {
                let uri = map
                    .get("uri")
                    .and_then(|item| item.as_str())
                    .filter(|uri| !uri.is_empty())
                    .ok_or_else(|| ApiError::rejected("Invalid delivery photo format"))?;
                let file_name = map
                    .get("fileName")
                    .and_then(|item| item.as_str())
                    .filter(|name| !name.is_empty())
                    .map(|name| name.to_string());
                let mime = map
                    .get("type")
                    .and_then(|item| item.as_str())
                    .filter(|mime| !mime.is_empty())
                    .map(|mime| mime.to_string());
                Ok(Self::File {
                    uri: uri.to_string(),
                    file_name,
                    mime,
                    bytes: None,
                })
            }
            _ => Err(ApiError::rejected("Invalid delivery photo format")),
        }
    }

    fn from_text(text: &str) -> Result<Self, ApiError> {
        if text.starts_with("file://") || text.starts_with("content://") {
            return Ok(Self::File {
                uri: text.to_string(),
                file_name: Some("delivery-photo.jpg".to_string()),
                mime: Some("image/jpeg".to_string()),
                bytes: None,
            });
        }
        if text.starts_with("data:image/") {
            return Ok(Self::DataUrl(text.to_string()));
        }
        Err(ApiError::rejected("Invalid delivery photo format"))
    }
}

pub fn get_deliveries(api: &ApiClient, params: &Value) -> Result<Value, ApiError> {
    Ok(unwrap_data(api.get("/deliveries", params)?))
}

pub fn get_delivery(api: &ApiClient, id: &str) -> Result<Value, ApiError> {
    let payload = unwrap_data(api.get(&format!("/deliveries/{id}"), &Value::Null)?);
    Ok(match payload.get("delivery") {
        Some(delivery) if !delivery.is_null() => delivery.clone(),
        _ => payload,
    })
}

pub fn acknowledge_change(api: &ApiClient, id: &str) -> Result<Value, ApiError> {
    let body = api.patch(&format!("/deliveries/{id}/acknowledge-change"), &json!({}))?;
    if let Some(data) = body.get("data") {
        if let Some(delivery) = data.get("delivery") {
            if !delivery.is_null() {
                return Ok(delivery.clone());
            }
        }
        if data.is_object() {
            return Ok(data.clone());
        }
    }
    Ok(body)
}

pub fn complete_delivery(api: &ApiClient, id: &str, data: &Value) -> Result<Value, ApiError> {
    api.post(&format!("/deliveries/{id}/complete"), data)
}

pub fn update_delivery_status(
    api: &ApiClient,
    id: &str,
    status: &str,
    proof: Option<&Value>,
    bag_id: Option<&str>,
) -> Result<Value, ApiError> {
    let payload = status_payload(status, proof, bag_id);
    if status == "delivered" {
        return complete_delivery(api, id, &payload);
    }
    api.put(&format!("/deliveries/{id}/status"), &payload)
}

pub fn upload_delivery_photo(
    api: &ApiClient,
    id: &str,
    photo_data: &Value,
) -> Result<Value, ApiError> {
    api.post(&format!("/deliveries/{id}/photo"), photo_data)
}

pub fn upload_photo(
    api: &ApiClient,
    photo: &PhotoInput,
    session_token: Option<Option<String>>,
) -> Result<String, ApiError> {
    let parts = photo_parts(photo)?;
    let (status, payload) =
        api.exchange_multipart("/upload/delivery-photo", parts, session_token)?;
    if !(200..300).contains(&status) {
        let message = payload
            .get("message")
            .and_then(|value| value.as_str())
            .filter(|text| !text.is_empty())
            .unwrap_or("Photo upload failed");
        return Err(ApiError::http(status, message));
    }
    photo_url(&payload)
}

pub fn get_delivery_history(api: &ApiClient, params: &Value) -> Result<Value, ApiError> {
    get_deliveries(api, params)
}

pub fn complete_bag_collection_task(
    api: &ApiClient,
    delivery_id: &str,
    collected_bag_ids: &[&str],
) -> Result<Value, ApiError> {
    api.put(
        &format!("/deliveries/{delivery_id}/status"),
        &json!({
            "status": "completed",
            "bagIds": collected_bag_ids,
        }),
    )
}

fn status_payload(status: &str, proof: Option<&Value>, bag_id: Option<&str>) -> Value {
    let mut payload = serde_json::Map::new();
    payload.insert("status".to_string(), Value::String(status.to_string()));
    if let Some(proof) = proof {
        if include_value(proof) {
            payload.insert("proof".to_string(), proof.clone());
        }
    }
    if let Some(bag_id) = bag_id.filter(|value| !value.is_empty()) {
        payload.insert("bagId".to_string(), Value::String(bag_id.to_string()));
    }
    Value::Object(payload)
}

fn include_value(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().map(|number| number != 0.0).unwrap_or(true),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn photo_parts(photo: &PhotoInput) -> Result<Multipart, ApiError> {
    match photo {
        PhotoInput::DataUrl(url) => {
            if !url.starts_with("data:image/") {
                return Err(ApiError::rejected("Invalid delivery photo format"));
            }
            Ok(Multipart::new().text("image", url))
        }
        PhotoInput::File {
            uri,
            file_name,
            mime,
            bytes,
        } => {
            if uri.is_empty() && bytes.is_none() {
                return Err(ApiError::rejected("Invalid delivery photo format"));
            }
            let (name, mime_type) = file_meta(uri, file_name, mime);
            let data = load_bytes(uri, bytes)?;
            Ok(Multipart::new().file("image", name, mime_type, data))
        }
    }
}

fn file_meta(uri: &str, file_name: &Option<String>, mime: &Option<String>) -> (String, String) {
    let from_uri = uri_basename(uri);
    let name = file_name
        .clone()
        .filter(|value| !value.is_empty())
        .unwrap_or(from_uri.clone());
    let mime_type = mime
        .clone()
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| {
            let extension = if from_uri.contains('.') {
                from_uri
                    .rsplit('.')
                    .next()
                    .unwrap_or("jpg")
                    .to_ascii_lowercase()
            } else {
                "jpg".to_string()
            };
            if extension == "png" {
                "image/png".to_string()
            } else {
                "image/jpeg".to_string()
            }
        });
    (name, mime_type)
}

fn uri_basename(uri: &str) -> String {
    let base = uri.rsplit('/').next().unwrap_or("");
    if base.is_empty() {
        "delivery-photo.jpg".to_string()
    } else {
        base.to_string()
    }
}

fn load_bytes(uri: &str, bytes: &Option<Vec<u8>>) -> Result<Vec<u8>, ApiError> {
    if let Some(bytes) = bytes {
        return Ok(bytes.clone());
    }
    let path = uri.strip_prefix("file://").unwrap_or(uri);
    std::fs::read(path).map_err(|err| ApiError {
        message: format!("Failed to read photo: {err}"),
        status: None,
        retryable_override: None,
    })
}

fn photo_url(payload: &Value) -> Result<String, ApiError> {
    let candidates = [
        payload.get("url"),
        payload.get("data").and_then(|data| data.get("url")),
        payload.get("data").and_then(|data| data.get("photoUrl")),
    ];
    let mut chosen = None;
    for value in candidates.into_iter().flatten() {
        if js_truthy(value) {
            chosen = Some(value);
            break;
        }
    }
    match chosen.and_then(|value| value.as_str()) {
        Some(url) if !url.trim().is_empty() => Ok(url.to_string()),
        _ => Err(ApiError::rejected(
            "Photo upload returned no image URL. Please try again.",
        )),
    }
}

fn js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64().map(|number| number != 0.0).unwrap_or(false),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{ApiClient, MemoryStore, ScriptedTransport, DEFAULT_API_BASE_URL};
    use crate::storage::KeyValueStore;
    use serde_json::json;
    use std::sync::Arc;

    fn api_with(transport: &ScriptedTransport, store: &MemoryStore) -> ApiClient {
        ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            Arc::new(store.clone()),
        )
    }

    #[test]
    fn get_delivery_unwraps_server_envelope() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"data":{"delivery":{"_id":"a"},"bags":[]}}"#);
        let api = api_with(&transport, &MemoryStore::new());
        assert_eq!(get_delivery(&api, "a").unwrap(), json!({"_id": "a"}));
        assert_eq!(
            transport.requests()[0].url,
            "https://matterapp.online/api/deliveries/a"
        );
    }

    #[test]
    fn upload_missing_url_is_rejected() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"success":true}"#);
        let api = api_with(&transport, &MemoryStore::new());
        let photo = PhotoInput::File {
            uri: "file://a.jpg".to_string(),
            file_name: None,
            mime: None,
            bytes: Some(vec![1, 2, 3]),
        };
        let err = upload_photo(&api, &photo, None).unwrap_err();
        assert!(err.message.contains("no image URL"));
        assert!(!err.is_retryable());
        assert_eq!(err.status, None);
    }

    #[test]
    fn upload_reads_nested_photo_url_and_failed_status() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"data":{"photoUrl":"https://cdn.example/p.jpg"}}"#);
        transport.enqueue(413, br#"{"message":"too large"}"#);
        transport.enqueue(500, b"upstream");
        let api = api_with(&transport, &MemoryStore::new());
        let photo = PhotoInput::DataUrl("data:image/jpeg;base64,aaaa".to_string());
        assert_eq!(
            upload_photo(&api, &photo, Some(None)).unwrap(),
            "https://cdn.example/p.jpg"
        );
        let requests = transport.requests();
        let text = String::from_utf8_lossy(requests[0].body.as_ref().unwrap()).into_owned();
        assert!(text.contains("name=\"image\""));
        assert!(!text.contains("filename="));
        assert!(text.contains("data:image/jpeg;base64,aaaa"));
        assert!(transport.requests()[0]
            .headers
            .iter()
            .all(|(name, _)| !name.eq_ignore_ascii_case("authorization")));

        let err = upload_photo(&api, &photo, None).unwrap_err();
        assert_eq!(err.message, "too large");
        assert_eq!(err.status, Some(413));
        assert!(!err.is_retryable());
        let err = upload_photo(&api, &photo, None).unwrap_err();
        assert_eq!(err.message, "Photo upload failed");
        assert_eq!(err.status, Some(500));
        assert!(err.is_retryable());
    }

    #[test]
    fn file_part_uses_uri_name_and_png_mime() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"url":"https://cdn.example/p.png"}"#);
        let api = api_with(&transport, &MemoryStore::new());
        let photo = PhotoInput::File {
            uri: "file:///tmp/shot.PNG".to_string(),
            file_name: None,
            mime: None,
            bytes: Some(b"png".to_vec()),
        };
        upload_photo(&api, &photo, None).unwrap();
        let requests = transport.requests();
        let text = String::from_utf8_lossy(requests[0].body.as_ref().unwrap()).into_owned();
        assert!(text.contains("filename=\"shot.PNG\""));
        assert!(text.contains("Content-Type: image/png"));
    }

    #[test]
    fn invalid_photo_format_is_not_retryable() {
        let err = PhotoInput::from_value(&json!("https://example.com/a.jpg")).unwrap_err();
        assert_eq!(err.message, "Invalid delivery photo format");
        assert!(!err.is_retryable());
        let err = upload_photo(
            &api_with(&ScriptedTransport::new(), &MemoryStore::new()),
            &PhotoInput::DataUrl("file://nope".to_string()),
            None,
        )
        .unwrap_err();
        assert_eq!(err.message, "Invalid delivery photo format");
    }

    #[test]
    fn delivered_status_posts_complete_and_other_status_puts() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"ok":1}"#);
        transport.enqueue(200, br#"{"ok":2}"#);
        let api = api_with(&transport, &MemoryStore::new());
        let proof = json!({"verified": true});
        update_delivery_status(&api, "a", "delivered", Some(&proof), Some("BAG_0042")).unwrap();
        update_delivery_status(&api, "a", "failed", None, None).unwrap();
        assert_eq!(transport.requests()[0].method, "POST");
        assert!(transport.requests()[0]
            .url
            .ends_with("/deliveries/a/complete"));
        assert_eq!(
            serde_json::from_slice::<Value>(transport.requests()[0].body.as_ref().unwrap())
                .unwrap(),
            json!({"status": "delivered", "proof": {"verified": true}, "bagId": "BAG_0042"})
        );
        assert_eq!(transport.requests()[1].method, "PUT");
        assert!(transport.requests()[1]
            .url
            .ends_with("/deliveries/a/status"));
        assert_eq!(
            serde_json::from_slice::<Value>(transport.requests()[1].body.as_ref().unwrap())
                .unwrap(),
            json!({"status": "failed"})
        );
    }

    #[test]
    fn multipart_can_send_explicit_bearer_without_storage() {
        let store = MemoryStore::new();
        store.set("token", "stored").unwrap();
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"url":"https://cdn.example/p.jpg"}"#);
        let api = api_with(&transport, &store);
        let photo = PhotoInput::DataUrl("data:image/png;base64,aa".to_string());
        upload_photo(&api, &photo, Some(Some("captured".to_string()))).unwrap();
        let requests = transport.requests();
        let auth = requests[0]
            .headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
            .map(|(_, value)| value.clone());
        assert_eq!(auth.as_deref(), Some("Bearer captured"));
        assert_eq!(store.get("token").unwrap().as_deref(), Some("stored"));
    }
}
