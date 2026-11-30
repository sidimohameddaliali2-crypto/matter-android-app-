pub const CHANNEL_ID: &str = "deliveries";
pub const CHANNEL_NAME: &str = "Delivery Assignments";

pub fn new_delivery_notification(count: u32) -> Option<(String, String)> {
    if count == 0 {
        return None;
    }
    let title = "📦 New Delivery Assignment".to_string();
    let body = if count == 1 {
        "You have 1 new delivery assigned. Tap to view.".to_string()
    } else {
        format!("You have {count} new deliveries assigned. Tap to view.")
    };
    Some((title, body))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notification_copy_matches_js() {
        assert_eq!(new_delivery_notification(0), None);
        assert_eq!(
            new_delivery_notification(1),
            Some((
                "📦 New Delivery Assignment".to_string(),
                "You have 1 new delivery assigned. Tap to view.".to_string(),
            ))
        );
        assert_eq!(
            new_delivery_notification(3),
            Some((
                "📦 New Delivery Assignment".to_string(),
                "You have 3 new deliveries assigned. Tap to view.".to_string(),
            ))
        );
        assert_eq!(CHANNEL_ID, "deliveries");
        assert_eq!(CHANNEL_NAME, "Delivery Assignments");
    }
}
