//! Service calls ported from `src/services/*Service.js`.

pub mod auth;
pub mod bag;
pub mod delivery;
pub mod driver;
pub mod notifications;
pub mod push_token;

pub use auth::{change_password, get_me, login, logout, update_profile};
pub use bag::{
    assign_bag, collect_bag, get_bag_details, get_bag_inventory, mark_bag_available, return_bag,
};
pub use delivery::{
    acknowledge_change, complete_bag_collection_task, complete_delivery, get_deliveries,
    get_delivery, update_delivery_status, upload_delivery_photo, upload_photo, PhotoInput,
};
pub use driver::{
    get_delivery_history, get_driver_deliveries, get_driver_profile, get_driver_stats,
    get_performance_metrics, get_route_directions, get_today_deliveries, local_date_range,
    update_driver_availability, update_driver_location, DateRange,
};
pub use notifications::{new_delivery_notification, CHANNEL_ID, CHANNEL_NAME};
pub use push_token::{register_push_token, unregister_push_token};

pub(crate) fn unwrap_data(body: serde_json::Value) -> serde_json::Value {
    match body.get("data") {
        Some(data) if !data.is_null() => data.clone(),
        _ => body,
    }
}
