//! Bag QR text is `BAG_XXXX`; the REST id is `BAG-XXXX`.

fn sanitize(value: &str) -> String {
    value.trim().to_uppercase()
}

pub fn is_bag_code(value: &str) -> bool {
    let sanitized = sanitize(value);
    let rest = if let Some(rest) = sanitized.strip_prefix("BAG-") {
        rest
    } else if let Some(rest) = sanitized.strip_prefix("BAG_") {
        rest
    } else {
        return false;
    };
    !rest.is_empty() && rest.chars().all(|ch| ch.is_ascii_alphanumeric())
}

/// Canonical REST resource id. Only a `BAG_` prefix is rewritten to `BAG-`.
pub fn to_bag_resource_id(value: &str) -> String {
    let sanitized = sanitize(value);
    match sanitized.strip_prefix("BAG_") {
        Some(rest) => format!("BAG-{rest}"),
        None => sanitized,
    }
}

/// Canonical scan/display code. Only a `BAG-` prefix is rewritten to `BAG_`.
pub fn to_bag_scan_code(value: &str) -> String {
    let sanitized = sanitize(value);
    match sanitized.strip_prefix("BAG-") {
        Some(rest) => format!("BAG_{rest}"),
        None => sanitized,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_scan_and_resource_ids() {
        assert_eq!(to_bag_resource_id(" bag_0042 "), "BAG-0042");
        assert_eq!(to_bag_scan_code("BAG-0042"), "BAG_0042");
        assert!(!is_bag_code("OTHER-42"));
        assert!(is_bag_code(" bag_0042 "));
        assert!(is_bag_code("BAG-0042"));
    }

    #[test]
    fn rejects_empty_bag_suffix() {
        assert!(!is_bag_code("BAG-"));
        assert!(!is_bag_code("BAG_"));
        assert!(!is_bag_code(""));
    }
}
