//! Delivery, driver-name, and UTC timestamp helpers. No timezone crate.

use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` in UTC. Years outside `-999..=9999` may exceed 4 digits.
pub fn iso_from_unix_ms(ms: i64) -> String {
    let millis = ms.rem_euclid(1000) as u32;
    let secs = ms.div_euclid(1000);
    let days = secs.div_euclid(86_400);
    let tod = secs.rem_euclid(86_400) as u32;
    let hour = tod / 3600;
    let minute = (tod % 3600) / 60;
    let second = tod % 60;
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub fn iso_now() -> String {
    iso_from_unix_ms(unix_ms_now())
}

pub fn unix_ms_now() -> i64 {
    match SystemTime::now().duration_since(UNIX_EPOCH) {
        Ok(duration) => i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
        Err(error) => -i64::try_from(error.duration().as_millis()).unwrap_or(i64::MAX),
    }
}

/// `_id`, then `id`. Null and non-scalars are skipped; numbers are decimal strings.
pub fn delivery_id(v: &Value) -> Option<String> {
    stringify_id(v.get("_id")).or_else(|| stringify_id(v.get("id")))
}

pub fn is_collection(d: &Value) -> bool {
    let kind = d.get("type").and_then(Value::as_str).unwrap_or("");
    kind == "Collection"
        || (kind == "Task" && d.get("taskType").and_then(Value::as_str) == Some("Bag Collection"))
}

pub fn customer_name(d: &Value) -> String {
    d.get("customer")
        .and_then(|customer| customer.get("name"))
        .and_then(truthy_text)
        .or_else(|| d.get("customerName").and_then(truthy_text))
        .unwrap_or_else(|| "Customer".to_string())
}

pub fn customer_address(d: &Value) -> String {
    d.get("customer")
        .and_then(|customer| customer.get("address"))
        .and_then(truthy_text)
        .or_else(|| d.get("address").and_then(truthy_text))
        .unwrap_or_else(|| "Address not available".to_string())
}

pub fn customer_zone(d: &Value) -> String {
    const KEYS: &[&str] = &["zone", "area", "district", "sector"];
    if let Some(customer) = d.get("customer") {
        if let Some(zone) = first_truthy_text(customer, KEYS) {
            return zone;
        }
    }
    first_truthy_text(d, KEYS).unwrap_or_else(|| "Zone \u{2014}".to_string())
}

/// `bagsAssigned ?? items ?? 0`. Only JSON null / a missing key falls through.
pub fn bags_assigned(d: &Value) -> i64 {
    for key in ["bagsAssigned", "items"] {
        if let Some(value) = d.get(key) {
            if let Some(count) = json_count(value) {
                return count;
            }
        }
    }
    0
}

pub fn note_icon(text: &str) -> &'static str {
    let lower = text.to_ascii_lowercase();
    if lower.contains("dog") || lower.contains("animal") || lower.contains("pet") {
        "🐕"
    } else if lower.contains("call") {
        "📞"
    } else if lower.contains("gate")
        || lower.contains("lift")
        || lower.contains("lobby")
        || lower.contains("door")
    {
        "🔑"
    } else {
        "📝"
    }
}

/// Device-local hour. Do not apply the UAE offset here.
pub fn greeting_word(hour: u32) -> &'static str {
    if hour < 12 {
        "Morning"
    } else if hour < 18 {
        "Afternoon"
    } else {
        "Evening"
    }
}

/// First truthy name, then email local-part. `[_-]+` becomes a space; ASCII word starts are uppercased.
pub fn display_name(user: Option<&Value>, profile: Option<&Value>) -> String {
    let candidates = [
        value_at(user, &["name"]),
        value_at(user, &["profile", "name"]),
        value_at(user, &["profile", "fullName"]),
        value_at(profile, &["name"]),
        value_at(profile, &["fullName"]),
        value_at(profile, &["profile", "name"]),
    ];
    for candidate in candidates {
        if let Some(text) = candidate.and_then(truthy_text) {
            return title_case_driver_name(&text);
        }
    }
    if let Some(local) = email_local(user) {
        return title_case_driver_name(&local);
    }
    "Driver".to_string()
}

pub fn initials(display_name: &str) -> String {
    let mut letters = String::new();
    for word in display_name.split(' ') {
        if word.is_empty() {
            continue;
        }
        if let Some(ch) = word.chars().next() {
            letters.push(ch);
            if letters.chars().count() >= 2 {
                break;
            }
        }
    }
    if letters.is_empty() {
        "DR".to_string()
    } else {
        letters.to_uppercase()
    }
}

/// Blank strings, null, and empty arrays/objects are false. Numbers and bools are true, including 0 and false.
pub fn has_value(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::String(text) => !js_trim(text).is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(map) => !map.is_empty(),
        Value::Number(_) | Value::Bool(_) => true,
    }
}

pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_trim_whitespace)
}

fn is_js_trim_whitespace(c: char) -> bool {
    matches!(
        c,
        '\u{0009}'
            | '\u{000A}'
            | '\u{000B}'
            | '\u{000C}'
            | '\u{000D}'
            | '\u{0020}'
            | '\u{00A0}'
            | '\u{1680}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202F}'
            | '\u{205F}'
            | '\u{3000}'
            | '\u{FEFF}'
    ) || ('\u{2000}'..='\u{200A}').contains(&c)
}

fn stringify_id(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => Some(number.to_string()),
        _ => None,
    }
}

fn truthy_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => {
            let finite = number.as_f64()?;
            if finite == 0.0 || !finite.is_finite() {
                None
            } else {
                Some(number.to_string())
            }
        }
        Value::Bool(true) => Some("true".to_string()),
        _ => None,
    }
}

fn first_truthy_text(value: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(text) = value.get(*key).and_then(truthy_text) {
            return Some(text);
        }
    }
    None
}

fn value_at<'a>(root: Option<&'a Value>, path: &[&str]) -> Option<&'a Value> {
    let mut current = root?;
    for key in path {
        current = current.get(*key)?;
    }
    Some(current)
}

fn email_local(user: Option<&Value>) -> Option<String> {
    let email = user?.get("email")?.as_str()?;
    if email.is_empty() {
        return None;
    }
    let local = email.split('@').next().unwrap_or("");
    if local.is_empty() {
        None
    } else {
        Some(local.to_string())
    }
}

/// `replace(/[_-]+/g, ' ')` then uppercase ASCII letters at `\b\w` boundaries.
fn title_case_driver_name(name: &str) -> String {
    let mut replaced = String::with_capacity(name.len());
    let mut in_separator = false;
    for ch in name.chars() {
        if ch == '_' || ch == '-' {
            if !in_separator {
                replaced.push(' ');
                in_separator = true;
            }
        } else {
            in_separator = false;
            replaced.push(ch);
        }
    }
    let mut out = String::with_capacity(replaced.len());
    let mut prev_word = false;
    for ch in replaced.chars() {
        let word = ch.is_ascii_alphanumeric() || ch == '_';
        if word && !prev_word && ch.is_ascii_lowercase() {
            out.push(ch.to_ascii_uppercase());
        } else {
            out.push(ch);
        }
        prev_word = word;
    }
    out
}

fn json_count(value: &Value) -> Option<i64> {
    match value {
        Value::Null => None,
        Value::Number(number) => Some(
            number
                .as_i64()
                .or_else(|| number.as_u64().and_then(|wide| i64::try_from(wide).ok()))
                .or_else(|| number.as_f64().map(|float| float as i64))
                .unwrap_or(0),
        ),
        Value::String(text) => Some(parse_count_str(text)),
        Value::Bool(flag) => Some(i64::from(*flag)),
        Value::Array(_) | Value::Object(_) => Some(0),
    }
}

fn parse_count_str(text: &str) -> i64 {
    let trimmed = text.trim();
    if let Ok(number) = trimmed.parse::<i64>() {
        return number;
    }
    trimmed
        .parse::<f64>()
        .map(|float| float as i64)
        .unwrap_or(0)
}

/// Howard Hinnant's `civil_from_days`. `z` is days since 1970-01-01.
fn civil_from_days(mut z: i64) -> (i32, u32, u32) {
    z += 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let mut year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    (year as i32, month as u32, day as u32)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn iso_epoch_and_known_utc_instants() {
        assert_eq!(iso_from_unix_ms(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_from_unix_ms(1), "1970-01-01T00:00:00.001Z");
        assert_eq!(iso_from_unix_ms(-1), "1969-12-31T23:59:59.999Z");
        assert_eq!(iso_from_unix_ms(1000), "1970-01-01T00:00:01.000Z");
        assert_eq!(iso_from_unix_ms(86_400_000), "1970-01-02T00:00:00.000Z");
        assert_eq!(iso_from_unix_ms(2_678_400_000), "1970-02-01T00:00:00.000Z");
        assert_eq!(iso_from_unix_ms(5_097_600_000), "1970-03-01T00:00:00.000Z");
        assert_eq!(iso_from_unix_ms(68_169_600_000), "1972-02-29T00:00:00.000Z");
        assert_eq!(
            iso_from_unix_ms(1_791_867_600_000),
            "2026-10-13T05:00:00.000Z"
        );
        assert_eq!(
            iso_from_unix_ms(1_791_835_260_000),
            "2026-10-12T20:01:00.000Z"
        );
    }

    #[test]
    fn unix_now_is_a_recent_instant() {
        let now = unix_ms_now();
        assert!(now > 1_700_000_000_000);
        assert!(now < 2_200_000_000_000);
        assert!(iso_now().ends_with('Z'));
        assert!(iso_now().contains('T'));
    }

    #[test]
    fn delivery_id_prefers_underscore_then_id() {
        assert_eq!(
            delivery_id(&json!({"_id": "a", "id": "b"})).as_deref(),
            Some("a")
        );
        assert_eq!(delivery_id(&json!({"id": 7})).as_deref(), Some("7"));
        assert_eq!(
            delivery_id(&json!({"_id": null, "id": "b"})).as_deref(),
            Some("b")
        );
        assert_eq!(
            delivery_id(&json!({"_id": "", "id": "b"})).as_deref(),
            Some("b")
        );
        assert_eq!(delivery_id(&json!({})), None);
    }

    #[test]
    fn collection_customer_and_bags_tolerate_missing_fields() {
        assert!(!is_collection(&json!({})));
        assert!(is_collection(&json!({"type": "Collection"})));
        assert!(is_collection(
            &json!({"type": "Task", "taskType": "Bag Collection"})
        ));
        assert!(!is_collection(
            &json!({"type": "Task", "taskType": "Other"})
        ));
        assert_eq!(customer_name(&json!({})), "Customer");
        assert_eq!(
            customer_name(&json!({"customer": {"name": ""}, "customerName": "Ada"})),
            "Ada"
        );
        assert_eq!(
            customer_name(&json!({"customer": {"name": "Sam"}, "customerName": "Ada"})),
            "Sam"
        );
        assert_eq!(customer_address(&json!({})), "Address not available");
        assert_eq!(
            customer_address(&json!({"customer": {"address": "1 St"}, "address": "2 St"})),
            "1 St"
        );
        assert_eq!(customer_zone(&json!({})), "Zone \u{2014}");
        assert_eq!(
            customer_zone(&json!({"customer": {"area": "Marina"}, "zone": "Other"})),
            "Marina"
        );
        assert_eq!(customer_zone(&json!({"sector": "S1"})), "S1");
        assert_eq!(bags_assigned(&json!({})), 0);
        assert_eq!(bags_assigned(&json!({"bagsAssigned": 0, "items": 4})), 0);
        assert_eq!(bags_assigned(&json!({"bagsAssigned": null, "items": 4})), 4);
        assert_eq!(bags_assigned(&json!({"items": 3})), 3);
    }

    #[test]
    fn note_icon_and_greeting() {
        assert_eq!(note_icon("Beware of the DOG"), "🐕");
        assert_eq!(note_icon("has a pet"), "🐕");
        assert_eq!(note_icon("Please CALL on arrival"), "📞");
        assert_eq!(note_icon("Gate code 12"), "🔑");
        assert_eq!(note_icon("use the lift"), "🔑");
        assert_eq!(note_icon("leave it"), "📝");
        assert_eq!(greeting_word(0), "Morning");
        assert_eq!(greeting_word(11), "Morning");
        assert_eq!(greeting_word(12), "Afternoon");
        assert_eq!(greeting_word(17), "Afternoon");
        assert_eq!(greeting_word(18), "Evening");
        assert_eq!(greeting_word(23), "Evening");
    }

    #[test]
    fn display_name_and_initials() {
        assert_eq!(display_name(None, None), "Driver");
        let user = json!({"name": "jane_doe", "email": "other@example.com"});
        assert_eq!(display_name(Some(&user), None), "Jane Doe");
        let email_only = json!({"email": "jane.doe@example.com"});
        assert_eq!(display_name(Some(&email_only), None), "Jane.Doe");
        let nested = json!({"profile": {"fullName": "lee_ann"}});
        assert_eq!(display_name(Some(&nested), None), "Lee Ann");
        let profile = json!({"profile": {"name": "kim-lee"}});
        assert_eq!(display_name(None, Some(&profile)), "Kim Lee");
        let user_name = json!({"name": "ann"});
        let profile_name = json!({"name": "bob"});
        assert_eq!(display_name(Some(&user_name), Some(&profile_name)), "Ann");
        assert_eq!(initials("Jane Doe"), "JD");
        assert_eq!(initials("Jane Doe Extra"), "JD");
        assert_eq!(initials("Lee  Ann"), "LA");
        assert_eq!(initials("Driver"), "D");
        assert_eq!(initials(""), "DR");
        assert_eq!(initials("   "), "DR");
    }

    #[test]
    fn has_value_matches_delivery_details() {
        assert!(!has_value(&Value::Null));
        assert!(!has_value(&json!("")));
        assert!(!has_value(&json!("  \n")));
        assert!(has_value(&json!("x")));
        assert!(!has_value(&json!([])));
        assert!(has_value(&json!([null])));
        assert!(!has_value(&json!({})));
        assert!(has_value(&json!({"a": 1})));
        assert!(has_value(&json!(0)));
        assert!(has_value(&json!(false)));
        assert!(has_value(&json!(true)));
    }
}
