use crate::api::{ApiClient, ApiError};
use crate::services::unwrap_data;
use serde_json::{json, Value};

const UAE_OFFSET_MS: i64 = 240 * 60 * 1000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DateRange {
    pub today: String,
    pub date_from_ms: i64,
    pub date_to_ms: i64,
    pub date_from_iso: String,
    pub date_to_iso: String,
}

/// UAE calendar window. `now_ms + 4h` is wall time stored as a UTC timestamp,
/// so the hour is read from that timeline and not from the device zone.
pub fn local_date_range(now_ms: i64) -> DateRange {
    let shifted = now_ms + UAE_OFFSET_MS;
    let shifted_iso = crate::domain::iso_from_unix_ms(shifted);
    let today = shifted_iso.chars().take(10).collect();
    let midnight = shifted - shifted.rem_euclid(DAY_MS);
    let date_from_ms = midnight - UAE_OFFSET_MS;
    let hour = shifted.rem_euclid(DAY_MS) / 3_600_000;
    let span = if hour >= 14 { 2 * DAY_MS } else { DAY_MS };
    let date_to_ms = date_from_ms + span - 1;
    DateRange {
        today,
        date_from_ms,
        date_to_ms,
        date_from_iso: crate::domain::iso_from_unix_ms(date_from_ms),
        date_to_iso: crate::domain::iso_from_unix_ms(date_to_ms),
    }
}

pub fn get_driver_profile(api: &ApiClient, id: &str) -> Result<Value, ApiError> {
    Ok(unwrap_data(
        api.get(&format!("/drivers/{id}"), &Value::Null)?,
    ))
}

pub fn get_driver_deliveries(api: &ApiClient, id: &str) -> Result<Value, ApiError> {
    if id.is_empty() {
        return Err(driver_id_required());
    }
    Ok(unwrap_data(
        api.get("/deliveries", &json!({ "driverId": id }))?,
    ))
}

pub fn get_today_deliveries(api: &ApiClient, driver_id: &str) -> Result<Value, ApiError> {
    get_today_deliveries_at(api, driver_id, crate::domain::unix_ms_now())
}

fn get_today_deliveries_at(
    api: &ApiClient,
    driver_id: &str,
    now_ms: i64,
) -> Result<Value, ApiError> {
    if driver_id.is_empty() {
        return Err(driver_id_required());
    }
    let body = match api.get("/deliveries/driver/today", &Value::Null) {
        Ok(body) => body,
        Err(_) => {
            let range = local_date_range(now_ms);
            let query = json!({
                "driverId": driver_id,
                "dateFrom": range.date_from_iso,
                "dateTo": range.date_to_iso,
                "limit": 5000,
            });
            api.get("/deliveries", &query)?
        }
    };
    Ok(unwrap_data(body))
}

pub fn get_delivery_history(
    api: &ApiClient,
    driver_id: &str,
    date_from: Option<&str>,
    date_to: Option<&str>,
) -> Result<Value, ApiError> {
    let mut params = serde_json::Map::new();
    params.insert("driverId".to_string(), Value::String(driver_id.to_string()));
    params.insert("status".to_string(), Value::String("delivered".to_string()));
    if let Some(date_from) = date_from.filter(|value| !value.is_empty()) {
        params.insert("dateFrom".to_string(), Value::String(date_from.to_string()));
    }
    if let Some(date_to) = date_to.filter(|value| !value.is_empty()) {
        params.insert("dateTo".to_string(), Value::String(date_to.to_string()));
    }
    Ok(unwrap_data(api.get("/deliveries", &Value::Object(params))?))
}

pub fn update_driver_location(
    api: &ApiClient,
    id: &str,
    latitude: f64,
    longitude: f64,
) -> Result<Value, ApiError> {
    api.put(
        &format!("/drivers/{id}/location"),
        &json!({
            "latitude": latitude,
            "longitude": longitude,
            "timestamp": crate::domain::iso_now(),
        }),
    )
}

pub fn get_route_directions(api: &ApiClient, id: &str, points: &Value) -> Result<Value, ApiError> {
    api.post(
        &format!("/drivers/{id}/route-directions"),
        &json!({ "points": points }),
    )
}

pub fn update_driver_availability(
    api: &ApiClient,
    id: &str,
    is_available: bool,
) -> Result<Value, ApiError> {
    api.put(
        &format!("/drivers/{id}/availability"),
        &json!({
            "isAvailable": is_available,
            "timestamp": crate::domain::iso_now(),
        }),
    )
}

pub fn get_driver_stats(api: &ApiClient, id: &str) -> Result<Value, ApiError> {
    Ok(unwrap_data(
        api.get(&format!("/drivers/{id}/stats"), &Value::Null)?,
    ))
}

pub fn get_performance_metrics(
    api: &ApiClient,
    id: &str,
    timeframe: Option<&str>,
) -> Result<Value, ApiError> {
    let timeframe = timeframe.unwrap_or("week");
    Ok(unwrap_data(api.get(
        &format!("/drivers/{id}/metrics"),
        &json!({ "timeframe": timeframe }),
    )?))
}

fn driver_id_required() -> ApiError {
    ApiError {
        message: "Driver ID is required".to_string(),
        status: None,
        retryable_override: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::{ApiClient, MemoryStore, ScriptedTransport, DEFAULT_API_BASE_URL};
    use serde_json::json;
    use std::collections::HashMap;
    use std::sync::Arc;

    fn api_with(transport: &ScriptedTransport) -> ApiClient {
        ApiClient::new(
            DEFAULT_API_BASE_URL,
            Arc::new(transport.clone()),
            Arc::new(MemoryStore::new()),
        )
    }

    fn percent_decode(input: &str) -> String {
        let bytes = input.as_bytes();
        let mut out = Vec::new();
        let mut index = 0;
        while index < bytes.len() {
            if bytes[index] == b'%' && index + 2 < bytes.len() {
                if let Ok(value) = u8::from_str_radix(
                    std::str::from_utf8(&bytes[index + 1..index + 3]).unwrap_or(""),
                    16,
                ) {
                    out.push(value);
                    index += 3;
                    continue;
                }
            }
            out.push(bytes[index]);
            index += 1;
        }
        String::from_utf8_lossy(&out).into_owned()
    }

    fn query_map(url: &str) -> HashMap<String, String> {
        let query = url.split_once('?').map(|(_, query)| query).unwrap_or("");
        query
            .split('&')
            .filter(|pair| !pair.is_empty())
            .map(|pair| {
                let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
                (percent_decode(key), percent_decode(value))
            })
            .collect()
    }

    #[test]
    fn local_date_range_opens_next_day_at_14_uae() {
        let afternoon = local_date_range(1_791_799_200_000);
        assert_eq!(afternoon.today, "2026-10-12");
        assert_eq!(afternoon.date_from_ms, 1_791_748_800_000);
        assert_eq!(afternoon.date_to_ms, 1_791_921_599_999);
        assert_eq!(afternoon.date_from_iso, "2026-10-11T20:00:00.000Z");
        assert_eq!(afternoon.date_to_iso, "2026-10-13T19:59:59.999Z");

        let before = local_date_range(1_791_799_140_000);
        assert_eq!(before.today, "2026-10-12");
        assert_eq!(before.date_from_ms, 1_791_748_800_000);
        assert_eq!(before.date_to_ms, 1_791_835_199_999);
        assert_eq!(before.date_from_iso, "2026-10-11T20:00:00.000Z");
        assert_eq!(before.date_to_iso, "2026-10-12T19:59:59.999Z");
    }

    #[test]
    fn today_endpoint_falls_back_with_uae_range_after_14() {
        let transport = ScriptedTransport::new();
        transport.enqueue_network_error();
        transport.enqueue(200, br#"{"data":{"deliveries":[]}}"#);
        let api = api_with(&transport);
        let body = get_today_deliveries_at(&api, "driver", 1_791_885_660_000).unwrap();
        assert_eq!(body, json!({"deliveries": []}));
        let requests = transport.requests();
        assert_eq!(requests.len(), 2);
        assert_eq!(
            requests[0].url,
            "https://matterapp.online/api/deliveries/driver/today"
        );
        assert_eq!(requests[1].method, "GET");
        let query = query_map(&requests[1].url);
        assert_eq!(query.get("driverId").map(String::as_str), Some("driver"));
        assert_eq!(
            query.get("dateFrom").map(String::as_str),
            Some("2026-10-12T20:00:00.000Z")
        );
        assert_eq!(
            query.get("dateTo").map(String::as_str),
            Some("2026-10-14T19:59:59.999Z")
        );
        assert_eq!(query.get("limit").map(String::as_str), Some("5000"));
    }

    #[test]
    fn empty_driver_id_is_rejected_before_the_network() {
        let transport = ScriptedTransport::new();
        let api = api_with(&transport);
        let err = get_driver_deliveries(&api, "").unwrap_err();
        assert_eq!(err.message, "Driver ID is required");
        assert!(get_today_deliveries_at(&api, "", 0).is_err());
        assert!(transport.requests().is_empty());
    }

    #[test]
    fn route_directions_returns_raw_body() {
        let transport = ScriptedTransport::new();
        transport.enqueue(200, br#"{"data":{"polyline":"abc"},"extra":1}"#);
        let api = api_with(&transport);
        let body = get_route_directions(&api, "d1", &json!([{"lat": 1}])).unwrap();
        assert_eq!(body, json!({"data": {"polyline": "abc"}, "extra": 1}));
        assert_eq!(transport.requests()[0].method, "POST");
        assert!(transport.requests()[0]
            .url
            .ends_with("/drivers/d1/route-directions"));
    }
}
