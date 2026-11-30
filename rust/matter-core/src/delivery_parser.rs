//! Normalizes the varied delivery-list envelopes into an array plus metadata.

use crate::domain::js_trim;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseMeta {
    pub raw_type: String,
    pub is_array: bool,
    pub keys: Vec<String>,
    pub original_length: usize,
    pub normalized_length: usize,
    pub path_matched: Option<String>,
    pub pagination: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn parse_delivery_response(raw: &Value) -> (Vec<Value>, ParseMeta) {
    let mut meta = ParseMeta {
        raw_type: js_typeof(raw).to_string(),
        is_array: raw.is_array(),
        keys: object_keys(raw),
        original_length: 0,
        normalized_length: 0,
        path_matched: None,
        pagination: None,
        error: None,
    };
    let (deliveries, path, pagination) = extract_deliveries(raw);
    meta.path_matched = path;
    meta.pagination = pagination;
    meta.original_length = deliveries.len();
    meta.normalized_length = deliveries.len();
    (deliveries, meta)
}

/// Adds `displayStatus`. Arrays are mapped; other fields are kept.
pub fn attach_display_status(delivery: Value) -> Value {
    match delivery {
        Value::Array(items) => Value::Array(items.into_iter().map(attach_one).collect()),
        other => attach_one(other),
    }
}

fn attach_one(delivery: Value) -> Value {
    let status = normalize_status(&delivery);
    match delivery {
        Value::Object(mut map) => {
            map.insert("displayStatus".to_string(), Value::String(status));
            Value::Object(map)
        }
        _ => {
            let mut map = Map::new();
            map.insert("displayStatus".to_string(), Value::String(status));
            Value::Object(map)
        }
    }
}

/// Cancel/fail/void/reject substrings win over the exact delivered set.
fn normalize_status(delivery: &Value) -> String {
    let raw = js_trim(&raw_status_text(delivery)).to_lowercase();
    if raw.contains("cancel")
        || raw.contains("fail")
        || raw.contains("void")
        || raw.contains("reject")
    {
        return "cancelled".to_string();
    }
    if matches!(
        raw.as_str(),
        "delivered" | "delivery_delivered" | "completed" | "complete" | "done"
    ) {
        return "delivered".to_string();
    }
    if raw.contains("in-progress")
        || raw.contains("in progress")
        || raw.contains("enroute")
        || raw.contains("onroute")
        || raw.contains("picked")
        || raw.contains("out")
    {
        return "pending".to_string();
    }
    "pending".to_string()
}

fn raw_status_text(delivery: &Value) -> String {
    for key in ["status", "deliveryStatus", "state", "progress"] {
        if let Some(value) = delivery.get(key) {
            if let Some(text) = status_string(value) {
                return text;
            }
        }
    }
    String::new()
}

/// Truthy `||` chain. Objects/arrays stop the chain without matching a status word.
fn status_string(value: &Value) -> Option<String> {
    match value {
        Value::Null | Value::Bool(false) => None,
        Value::Bool(true) => Some("true".to_string()),
        Value::Number(number) => {
            if number.as_f64() == Some(0.0) {
                None
            } else {
                Some(number.to_string())
            }
        }
        Value::String(text) if text.is_empty() => None,
        Value::String(text) => Some(text.clone()),
        Value::Array(_) | Value::Object(_) => Some(String::new()),
    }
}

fn extract_deliveries(raw: &Value) -> (Vec<Value>, Option<String>, Option<Value>) {
    if let Some(items) = raw.as_array() {
        return (items.clone(), Some("rootArray".to_string()), None);
    }
    let Some(obj) = raw.as_object() else {
        return (Vec::new(), None, None);
    };

    let success = obj.get("success").is_some_and(is_js_truthy);
    let data = obj.get("data");
    let data_truthy = data.is_some_and(is_js_truthy);

    // `success && data` does not fall through into the else branch.
    if success && data_truthy {
        let data = data.unwrap();
        if let Some(items) = array_field(data, "deliveries") {
            return (
                items,
                Some("data.deliveries".to_string()),
                pagination_of(data),
            );
        } else if let Some(items) = data.as_array() {
            return (items.clone(), Some("data".to_string()), None);
        } else if let Some(items) = obj.get("deliveries").and_then(Value::as_array) {
            return (items.clone(), Some("deliveries".to_string()), None);
        }
        return (Vec::new(), None, None);
    }

    if let Some(items) = obj.get("deliveries").and_then(Value::as_array) {
        return (items.clone(), Some("deliveries".to_string()), None);
    } else if data_truthy {
        let data = data.unwrap();
        if let Some(items) = array_field(data, "deliveries") {
            return (
                items,
                Some("data.deliveries".to_string()),
                pagination_of(data),
            );
        }
    }
    if let Some(items) = data.and_then(Value::as_array) {
        return (items.clone(), Some("data".to_string()), None);
    }
    (Vec::new(), None, None)
}

fn array_field(value: &Value, key: &str) -> Option<Vec<Value>> {
    value.get(key).and_then(Value::as_array).cloned()
}

fn pagination_of(data: &Value) -> Option<Value> {
    let pagination = data.get("pagination")?;
    if is_js_truthy(pagination) {
        Some(pagination.clone())
    } else {
        None
    }
}

fn is_js_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => match number.as_f64() {
            Some(float) => float != 0.0 && !float.is_nan(),
            None => true,
        },
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn js_typeof(value: &Value) -> &'static str {
    match value {
        Value::Null | Value::Array(_) | Value::Object(_) => "object",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
    }
}

fn object_keys(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => (0..items.len()).map(|index| index.to_string()).collect(),
        Value::Object(map) => map.keys().cloned().collect(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_supported_envelopes() {
        let cases = [
            json!([{ "_id": "a" }]),
            json!({ "deliveries": [{ "_id": "a" }] }),
            json!({ "success": true, "data": { "deliveries": [{ "_id": "a" }] } }),
            json!({ "data": [{ "_id": "a" }] }),
        ];
        for raw in cases {
            let (deliveries, _) = parse_delivery_response(&raw);
            assert_eq!(deliveries, vec![json!({ "_id": "a" })]);
        }
    }

    #[test]
    fn handles_missing_response() {
        let (deliveries, meta) = parse_delivery_response(&Value::Null);
        assert!(deliveries.is_empty());
        assert_eq!(meta.raw_type, "object");
        assert!(!meta.is_array);
        assert!(meta.keys.is_empty());
        assert_eq!(meta.original_length, 0);
        assert_eq!(meta.normalized_length, 0);
        assert!(meta.path_matched.is_none());
        assert!(meta.pagination.is_none());
        assert!(meta.error.is_none());
    }

    #[test]
    fn keeps_failed_and_cancelled_out_of_delivered() {
        for status in ["delivery_failed", "delivery_cancelled", "rejected"] {
            let out = attach_display_status(json!({ "status": status, "_id": "a" }));
            assert_eq!(out["displayStatus"], "cancelled");
            assert_eq!(out["_id"], "a");
        }
    }

    #[test]
    fn out_for_delivery_remains_pending() {
        let out = attach_display_status(json!({ "status": "out_for_delivery", "keep": true }));
        assert_eq!(out["displayStatus"], "pending");
        assert_eq!(out["keep"], true);
        assert_eq!(out["status"], "out_for_delivery");
    }

    #[test]
    fn delivered_exact_set_and_missing_status() {
        for status in [
            "delivered",
            "delivery_delivered",
            "completed",
            "complete",
            "done",
        ] {
            let out = attach_display_status(json!({ "status": status }));
            assert_eq!(out["displayStatus"], "delivered", "{status}");
        }
        assert_eq!(attach_display_status(json!({}))["displayStatus"], "pending");
        let fallback = attach_display_status(json!({ "status": "", "deliveryStatus": "done" }));
        assert_eq!(fallback["displayStatus"], "delivered");
        let trimmed = attach_display_status(json!({ "status": " OUT_FOR_DELIVERY " }));
        assert_eq!(trimmed["displayStatus"], "pending");
    }

    #[test]
    fn attach_display_status_maps_arrays() {
        let out = attach_display_status(json!([
            { "status": "done", "keep": 1 },
            { "status": "rejected" }
        ]));
        assert!(out.is_array());
        assert_eq!(out[0]["displayStatus"], "delivered");
        assert_eq!(out[0]["keep"], 1);
        assert_eq!(out[1]["displayStatus"], "cancelled");
    }

    #[test]
    fn success_data_branch_does_not_use_else_priority() {
        let nested_first = json!({
            "success": true,
            "deliveries": [{ "_id": "top" }],
            "data": { "deliveries": [{ "_id": "nested" }], "pagination": { "page": 2 } }
        });
        let (deliveries, meta) = parse_delivery_response(&nested_first);
        assert_eq!(deliveries, vec![json!({ "_id": "nested" })]);
        assert_eq!(meta.path_matched.as_deref(), Some("data.deliveries"));
        assert_eq!(meta.pagination, Some(json!({ "page": 2 })));

        let top_first = json!({
            "success": false,
            "deliveries": [{ "_id": "top" }],
            "data": { "deliveries": [{ "_id": "nested" }] }
        });
        let (deliveries, meta) = parse_delivery_response(&top_first);
        assert_eq!(deliveries, vec![json!({ "_id": "top" })]);
        assert_eq!(meta.path_matched.as_deref(), Some("deliveries"));
        assert!(meta.pagination.is_none());

        let data_array = json!({
            "success": true,
            "data": [{ "_id": "arr" }],
            "deliveries": [{ "_id": "top" }]
        });
        let (deliveries, meta) = parse_delivery_response(&data_array);
        assert_eq!(deliveries[0]["_id"], "arr");
        assert_eq!(meta.path_matched.as_deref(), Some("data"));

        let else_top = json!({
            "data": [{ "_id": "arr" }],
            "deliveries": [{ "_id": "top" }]
        });
        let (deliveries, meta) = parse_delivery_response(&else_top);
        assert_eq!(deliveries[0]["_id"], "top");
        assert_eq!(meta.path_matched.as_deref(), Some("deliveries"));
    }

    #[test]
    fn root_array_meta_and_falsy_pagination() {
        let (deliveries, meta) = parse_delivery_response(&json!([{ "_id": "a", "foo": 1 }]));
        assert_eq!(deliveries[0]["foo"], 1);
        assert!(meta.is_array);
        assert_eq!(meta.raw_type, "object");
        assert_eq!(meta.path_matched.as_deref(), Some("rootArray"));
        assert_eq!(meta.keys, vec!["0".to_string()]);
        assert_eq!(meta.original_length, 1);

        let raw = json!({
            "success": true,
            "data": { "deliveries": [{ "_id": "a" }], "pagination": 0 }
        });
        let (_, meta) = parse_delivery_response(&raw);
        assert!(meta.pagination.is_none());

        let serialized = serde_json::to_value(&meta).unwrap();
        assert_eq!(serialized["rawType"], "object");
        assert_eq!(serialized["pathMatched"], "data.deliveries");
        assert!(serialized["pagination"].is_null());
        assert!(serialized.get("error").is_none());
        assert_eq!(serialized["normalizedLength"], 1);
    }
}
