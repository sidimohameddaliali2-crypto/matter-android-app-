use crate::api::{ApiClient, ApiError};
use crate::bag_id::{is_bag_code, to_bag_resource_id};
use crate::services::unwrap_data;
use serde_json::{json, Value};

fn resource_id(bag_id: &str) -> Result<String, ApiError> {
    if !is_bag_code(bag_id) {
        return Err(ApiError::rejected("Invalid bag id"));
    }
    Ok(to_bag_resource_id(bag_id))
}

pub fn return_bag(
    api: &ApiClient,
    bag_id: &str,
    notes: &str,
    photo_url: Option<&str>,
) -> Result<Value, ApiError> {
    let normalized = resource_id(bag_id)?;
    let mut payload = json!({
        "bagId": normalized,
        "notes": notes,
    });
    if let Some(photo_url) = photo_url.filter(|url| !url.is_empty()) {
        payload["photoUrl"] = Value::String(photo_url.to_string());
    }
    api.patch(&format!("/bags/{normalized}/return"), &payload)
}

pub fn collect_bag(
    api: &ApiClient,
    bag_id: &str,
    qr_code: Option<&str>,
) -> Result<Value, ApiError> {
    let normalized = resource_id(bag_id)?;
    let mut payload = json!({ "bagId": normalized });
    if let Some(qr_code) = qr_code.filter(|code| !code.is_empty()) {
        payload["qrCode"] = Value::String(qr_code.to_string());
    }
    api.post(&format!("/bags/{normalized}/collect"), &payload)
}

pub fn get_bag_details(api: &ApiClient, bag_id: &str) -> Result<Value, ApiError> {
    let normalized = resource_id(bag_id)?;
    Ok(unwrap_data(
        api.get(&format!("/bags/{normalized}"), &Value::Null)?,
    ))
}

pub fn get_bag_inventory(api: &ApiClient) -> Result<Value, ApiError> {
    Ok(unwrap_data(api.get("/bags/inventory", &Value::Null)?))
}

pub fn assign_bag(
    api: &ApiClient,
    bag_id: &str,
    customer_id: &str,
    customer_name: &str,
    delivery_id: &str,
) -> Result<Value, ApiError> {
    let normalized = resource_id(bag_id)?;
    api.patch(
        "/bags/reassign",
        &json!({
            "bagId": normalized,
            "customerId": customer_id,
            "customerName": customer_name,
            "deliveryId": delivery_id,
        }),
    )
}

pub fn mark_bag_available(api: &ApiClient, bag_id: &str) -> Result<Value, ApiError> {
    let normalized = resource_id(bag_id)?;
    api.patch(
        &format!("/bags/{normalized}/return"),
        &json!({ "status": "available" }),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{ApiClient, MemoryStore, ScriptedTransport, DEFAULT_API_BASE_URL};
    use serde_json::json;
    use std::sync::Arc;

    #[test]
    fn return_bag_normalizes_qr_resource_id() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, b"{}");
        let api = ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            Arc::new(MemoryStore::new()),
        );
        return_bag(&api, "BAG_0042", "note", None).unwrap();
        let request = &transport.requests()[0];
        assert_eq!(request.method, "PATCH");
        assert_eq!(
            request.url,
            "https://matterapp.online/api/bags/BAG-0042/return"
        );
        assert_eq!(
            serde_json::from_slice::<Value>(request.body.as_ref().unwrap()).unwrap(),
            json!({"bagId": "BAG-0042", "notes": "note"})
        );
    }
}
