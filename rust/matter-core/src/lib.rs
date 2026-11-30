//! Pure Rust core for the Delivery Driver app.
//! Android must not be referenced from this crate.

pub mod api;
pub mod auth_session;
pub mod bag_id;
pub mod delivery_parser;
pub mod domain;
pub mod offline_sync;
pub mod photo_storage;
pub mod route_navigator;
pub mod route_progress;
pub mod services;
pub mod storage;
pub mod store;
pub mod uae_time;
