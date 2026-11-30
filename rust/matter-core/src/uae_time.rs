//! UAE civil day for a fixed UTC+4 offset. No DST.

use crate::domain::iso_from_unix_ms;

pub const UAE_OFFSET_MINUTES: i64 = 4 * 60;
const UAE_OFFSET_MS: i64 = UAE_OFFSET_MINUTES * 60_000;

/// Same `YYYY-MM-DD` after shifting both instants by +4h. Empty or unparseable input is false.
pub fn is_same_uae_day(date_string: &str, compare_unix_ms: i64) -> bool {
    if date_string.is_empty() {
        return false;
    }
    let Some(parsed) = parse_js_date_ms(date_string) else {
        return false;
    };
    match (uae_day_key(parsed), uae_day_key(compare_unix_ms)) {
        (Some(left), Some(right)) => left == right,
        _ => false,
    }
}

pub fn is_today_uae(date_string: &str, now_ms: i64) -> bool {
    is_same_uae_day(date_string, now_ms)
}

/// Same UAE day, or after 14:00 UAE the next UTC+24h instant's UAE day.
pub fn is_available_delivery_day(date_string: &str, now_ms: i64) -> bool {
    if is_same_uae_day(date_string, now_ms) {
        return true;
    }
    let Some(next) = now_ms.checked_add(86_400_000) else {
        return false;
    };
    uae_hour(now_ms) >= 14 && is_same_uae_day(date_string, next)
}

/// UTC hour of `now_ms + 4h`, which is the UAE wall-clock hour.
pub fn uae_hour(now_ms: i64) -> u32 {
    let shifted = now_ms.saturating_add(UAE_OFFSET_MS);
    let secs = shifted.div_euclid(1000);
    let tod = secs.rem_euclid(86_400);
    (tod / 3600) as u32
}

fn uae_day_key(epoch_ms: i64) -> Option<String> {
    let shifted = epoch_ms.checked_add(UAE_OFFSET_MS)?;
    let iso = iso_from_unix_ms(shifted);
    iso.get(..10).map(str::to_string)
}

/// RFC3339 / ISO-8601. Date-only `YYYY-MM-DD` is UTC midnight (JS). Zone-less datetimes are UTC.
fn parse_js_date_ms(input: &str) -> Option<i64> {
    let bytes = input.as_bytes();
    let mut index = 0;
    let year = read_digits(bytes, &mut index, 4)? as i32;
    expect_byte(bytes, &mut index, b'-')?;
    let month = read_digits(bytes, &mut index, 2)?;
    expect_byte(bytes, &mut index, b'-')?;
    let day = read_digits(bytes, &mut index, 2)?;

    if index == bytes.len() {
        return civil_to_unix_ms(year, month, day, 0, 0, 0, 0);
    }

    let separator = *bytes.get(index)?;
    if separator != b'T' && separator != b't' {
        return None;
    }
    index += 1;
    let hour = read_digits(bytes, &mut index, 2)?;
    expect_byte(bytes, &mut index, b':')?;
    let minute = read_digits(bytes, &mut index, 2)?;
    let mut second = 0;
    let mut millis = 0;
    if bytes.get(index) == Some(&b':') {
        index += 1;
        second = read_digits(bytes, &mut index, 2)?;
        if bytes.get(index) == Some(&b'.') {
            index += 1;
            millis = read_millis(bytes, &mut index)?;
        }
    }
    let offset_ms = read_offset(bytes, &mut index)?;
    if index != bytes.len() {
        return None;
    }
    civil_to_unix_ms(year, month, day, hour, minute, second, millis)?.checked_sub(offset_ms)
}

fn civil_to_unix_ms(
    year: i32,
    month: u32,
    day: u32,
    hour: u32,
    minute: u32,
    second: u32,
    millis: u32,
) -> Option<i64> {
    if !is_valid_ymd(year, month, day) || hour > 23 || minute > 59 || second > 59 || millis > 999 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    let time =
        hour as i64 * 3_600_000 + minute as i64 * 60_000 + second as i64 * 1_000 + millis as i64;
    days.checked_mul(86_400_000)?.checked_add(time)
}

fn is_valid_ymd(year: i32, month: u32, day: u32) -> bool {
    let dim = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap(year) => 29,
        2 => 28,
        _ => return false,
    };
    (1..=dim).contains(&day)
}

fn is_leap(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

/// Days since 1970-01-01. Inverse of `civil_from_days` in `domain`.
fn days_from_civil(year: i32, month: u32, day: u32) -> i64 {
    let mut year = year as i64;
    let month = month as i64;
    let day = day as i64;
    if month <= 2 {
        year -= 1;
    }
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = (year - era * 400) as u64;
    let month_part = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * month_part + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy as u64;
    era * 146_097 + doe as i64 - 719_468
}

fn read_digits(bytes: &[u8], index: &mut usize, width: usize) -> Option<u32> {
    if *index + width > bytes.len() {
        return None;
    }
    let mut value = 0u32;
    for _ in 0..width {
        let byte = bytes[*index];
        if !byte.is_ascii_digit() {
            return None;
        }
        value = value * 10 + u32::from(byte - b'0');
        *index += 1;
    }
    Some(value)
}

fn expect_byte(bytes: &[u8], index: &mut usize, expected: u8) -> Option<()> {
    if bytes.get(*index) == Some(&expected) {
        *index += 1;
        Some(())
    } else {
        None
    }
}

fn read_millis(bytes: &[u8], index: &mut usize) -> Option<u32> {
    let start = *index;
    while bytes.get(*index).is_some_and(u8::is_ascii_digit) {
        *index += 1;
    }
    if *index == start {
        return None;
    }
    let mut millis = 0u32;
    let mut place = 100u32;
    for byte in &bytes[start..*index] {
        if place == 0 {
            break;
        }
        millis += u32::from(byte - b'0') * place;
        place /= 10;
    }
    Some(millis)
}

fn read_offset(bytes: &[u8], index: &mut usize) -> Option<i64> {
    if *index == bytes.len() {
        return Some(0);
    }
    let mark = bytes[*index];
    if mark == b'Z' || mark == b'z' {
        *index += 1;
        return Some(0);
    }
    let sign = match mark {
        b'+' => 1i64,
        b'-' => -1i64,
        _ => return None,
    };
    *index += 1;
    let hour = read_digits(bytes, index, 2)?;
    let minute = if bytes.get(*index) == Some(&b':') {
        *index += 1;
        read_digits(bytes, index, 2)?
    } else if bytes.len().saturating_sub(*index) >= 2
        && bytes[*index].is_ascii_digit()
        && bytes[*index + 1].is_ascii_digit()
    {
        read_digits(bytes, index, 2)?
    } else {
        0
    };
    if hour > 23 || minute > 59 {
        return None;
    }
    Some(sign * (i64::from(hour) * 3_600_000 + i64::from(minute) * 60_000))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `Date.parse('2026-10-13T05:00:00Z')`.
    const COMPARE_MS: i64 = 1_791_867_600_000;

    #[test]
    fn uae_midnight_boundary_uses_utc_plus_4() {
        assert!(is_same_uae_day("2026-10-12T20:01:00Z", COMPARE_MS));
        assert!(!is_same_uae_day("2026-10-12T19:59:00Z", COMPARE_MS));
        assert!(is_same_uae_day("2026-10-13T05:00:00Z", COMPARE_MS));
    }

    #[test]
    fn date_only_offset_and_invalid_inputs() {
        assert!(is_same_uae_day("2026-10-13", COMPARE_MS));
        assert!(!is_same_uae_day("2026-10-12", COMPARE_MS));
        assert!(is_same_uae_day("2026-10-13T00:30:00+04:00", COMPARE_MS));
        assert!(!is_same_uae_day("2026-10-12T23:30:00+04:00", COMPARE_MS));
        assert!(!is_same_uae_day("", COMPARE_MS));
        assert!(!is_same_uae_day("not-a-date", COMPARE_MS));
        assert!(!is_same_uae_day("2026-02-29T00:00:00Z", COMPARE_MS));
        assert!(is_today_uae("2026-10-12T20:01:00Z", COMPARE_MS));
        assert!(!is_today_uae("2026-10-12T19:59:00Z", COMPARE_MS));
    }

    #[test]
    fn available_after_14_uae_includes_next_day() {
        // 2026-10-12T10:00:00Z is 14:00 UAE. One minute earlier is 13:59.
        let at_14 = 1_791_799_200_000i64;
        let before_14 = at_14 - 60_000;
        assert_eq!(uae_hour(at_14), 14);
        assert_eq!(uae_hour(before_14), 13);
        assert!(is_available_delivery_day("2026-10-13T00:00:00Z", at_14));
        assert!(!is_available_delivery_day(
            "2026-10-13T00:00:00Z",
            before_14
        ));
        assert!(is_available_delivery_day("2026-10-12T12:00:00Z", at_14));
        assert!(!is_available_delivery_day("2026-10-14T00:00:00Z", at_14));
    }
}
