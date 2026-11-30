//! Route Navigator state machine. Pure: no GPS hardware and no map widget.
//! Geometry comes from [`crate::route_progress`]; delivery identity from [`crate::domain`].

use serde_json::Value;

use crate::domain::{bags_assigned, customer_address, customer_name, delivery_id, is_collection};
use crate::route_progress::{distance_meters, nearest_point_on_polyline, LatLng};

pub const OFF_ROUTE_THRESHOLD_M: f64 = 150.0;
pub const DEDUPE_COOLDOWN_MS: u64 = 8000;
pub const DEDUPE_MIN_MOVE_M: f64 = 25.0;
pub const GPS_TIME_INTERVAL_MS: u64 = 4000;
pub const GPS_DISTANCE_INTERVAL_M: f32 = 15.0;
pub const INITIAL_FIX_TIMEOUT_MS: u64 = 12_000;
pub const COMPLETION_FIX_TIMEOUT_MS: u64 = 8_000;

const DIRECTIONS_ERROR: &str = "Could not load driving directions.";

#[derive(Clone, Debug)]
pub struct Stop {
    pub delivery: Value,
    pub id: String,
    pub stop_number: i64,
    pub name: String,
    pub addr: String,
    pub latitude: f64,
    pub longitude: f64,
    pub bags: i64,
    pub bag_type: String,
    pub kind: String,
    pub note: String,
}

pub fn build_stops(deliveries: &[Value], completed_ids: &[String]) -> Vec<Stop> {
    let mut stops = Vec::new();
    for delivery in deliveries {
        if delivery.get("displayStatus").and_then(Value::as_str) != Some("pending") {
            continue;
        }
        let Some((latitude, longitude)) = gps_coords(delivery) else {
            continue;
        };
        let id = delivery_id(delivery).unwrap_or_default();
        if completed_ids.iter().any(|completed| completed == &id) {
            continue;
        }
        let filtered_index = stops.len();
        let stop_number = delivery
            .get("routeOrder")
            .and_then(Value::as_f64)
            .map(|order| (order + 1.0) as i64)
            .unwrap_or_else(|| {
                i64::try_from(filtered_index)
                    .unwrap_or(i64::MAX)
                    .saturating_add(1)
            });
        stops.push(Stop {
            name: customer_name(delivery),
            addr: customer_address(delivery),
            bags: bags_assigned(delivery),
            bag_type: if cooler_task(
                delivery
                    .get("taskType")
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            ) {
                "cooler".to_string()
            } else {
                "paper".to_string()
            },
            kind: if is_collection(delivery) {
                "collection".to_string()
            } else {
                "pending".to_string()
            },
            note: stop_note(delivery),
            delivery: delivery.clone(),
            id,
            stop_number,
            latitude,
            longitude,
        });
    }
    stops
}

#[derive(Clone, Debug, PartialEq)]
pub struct StepProgress {
    pub leg_index: usize,
    pub distance_left_in_leg: f64,
    pub step_text: String,
    pub maneuver: String,
    pub leg_duration_seconds: f64,
    pub leg_distance_meters: f64,
    pub distance_off_route: f64,
}

pub fn progress_along(position: LatLng, directions: &Value) -> Option<StepProgress> {
    let polyline_json = directions.get("polyline")?.as_array()?;
    if polyline_json.is_empty() {
        return None;
    }
    let legs = directions.get("legs")?.as_array()?;
    if legs.is_empty() {
        return None;
    }
    let polyline: Vec<LatLng> = polyline_json.iter().filter_map(lat_lng_value).collect();
    let on_route = nearest_point_on_polyline(&position, &polyline)?;

    let mut cumulative = 0.0;
    for (i, leg) in legs.iter().enumerate() {
        let leg_distance = number_or_zero(leg.get("distanceMeters"));
        let leg_end = cumulative + leg_distance;
        if on_route.distance_travelled <= leg_end || i + 1 == legs.len() {
            let into_leg = (on_route.distance_travelled - cumulative).max(0.0);
            let left_in_leg = (leg_distance - into_leg).max(0.0);
            let (step_text, maneuver) =
                step_at(leg.get("steps").and_then(Value::as_array), into_leg);
            return Some(StepProgress {
                leg_index: i,
                distance_left_in_leg: left_in_leg,
                step_text,
                maneuver,
                leg_duration_seconds: number_or_zero(leg.get("durationSeconds")),
                leg_distance_meters: leg_distance,
                distance_off_route: on_route.distance_off_route,
            });
        }
        cumulative = leg_end;
    }
    None
}

/// `distance_left / max(4, (leg_distance || 1) / (leg_duration || 1))`.
/// JavaScript `||` treats `0` as missing, so a zero leg distance or duration becomes 1.
pub fn eta_seconds(distance_left: f64, leg_distance: f64, leg_duration: f64) -> f64 {
    let distance = if leg_distance == 0.0 {
        1.0
    } else {
        leg_distance
    };
    let duration = if leg_duration == 0.0 {
        1.0
    } else {
        leg_duration
    };
    distance_left / (distance / duration).max(4.0)
}

#[derive(Clone, Debug)]
pub struct Dedupe {
    pub destination_id: String,
    pub position: LatLng,
    pub timestamp_ms: i64,
}

pub fn should_skip_directions(
    last: Option<&Dedupe>,
    destination_id: &str,
    from: LatLng,
    now_ms: i64,
    force: bool,
) -> bool {
    if force {
        return false;
    }
    let Some(last) = last else {
        return false;
    };
    if last.destination_id != destination_id {
        return false;
    }
    let elapsed = now_ms.saturating_sub(last.timestamp_ms);
    let moved = distance_meters(&from, &last.position);
    elapsed < DEDUPE_COOLDOWN_MS as i64 && moved < DEDUPE_MIN_MOVE_M
}

#[derive(Clone, Debug)]
pub struct OffRouteTracker {
    streak: u8,
}

impl OffRouteTracker {
    pub fn new() -> Self {
        Self { streak: 0 }
    }

    pub fn reset(&mut self) {
        self.streak = 0;
    }

    /// Two consecutive driving fixes farther than [`OFF_ROUTE_THRESHOLD_M`] request a refetch.
    /// The firing sample clears the streak. Anything else clears it and returns false.
    pub fn observe(&mut self, phase_driving: bool, distance_off: Option<f64>) -> bool {
        if !phase_driving {
            self.streak = 0;
            return false;
        }
        match distance_off {
            Some(distance) if distance > OFF_ROUTE_THRESHOLD_M => {
                self.streak = self.streak.saturating_add(1);
                if self.streak >= 2 {
                    self.streak = 0;
                    true
                } else {
                    false
                }
            }
            _ => {
                self.streak = 0;
                false
            }
        }
    }
}

impl Default for OffRouteTracker {
    fn default() -> Self {
        Self::new()
    }
}

pub fn maneuver_kind(maneuver: &str) -> &'static str {
    if maneuver.contains("uturn") {
        "uturn"
    } else if maneuver.contains("left") {
        "left"
    } else if maneuver.contains("right") {
        "right"
    } else {
        "straight"
    }
}

pub fn direction_points(from: LatLng, stop: &Stop) -> Value {
    serde_json::json!({
        "points": [
            { "lat": from.latitude, "lng": from.longitude },
            { "lat": stop.latitude, "lng": stop.longitude }
        ]
    })
}

pub fn bag_tag_label(bags: i64, bag_type: &str) -> String {
    let icon = if bag_type == "cooler" { "❄" } else { "🛍" };
    let plural = if bags == 1 { "" } else { "s" };
    format!("{icon} {bags} {bag_type} bag{plural}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Idle,
    Driving,
    Arrived,
    Done,
}

#[derive(Clone, Debug)]
pub struct Navigator {
    pub phase: Phase,
    pub directions: Option<Value>,
    pub directions_loading: bool,
    pub directions_error: Option<String>,
    pub camera_mode_car: bool,
    pub off_route: OffRouteTracker,
    pub last_dedupe: Option<Dedupe>,
    pub last_active_id: Option<String>,
    pub request_gen: u64,
}

impl Navigator {
    pub fn new() -> Self {
        Self {
            phase: Phase::Idle,
            directions: None,
            directions_loading: false,
            directions_error: None,
            camera_mode_car: true,
            off_route: OffRouteTracker::new(),
            last_dedupe: None,
            last_active_id: None,
            request_gen: 0,
        }
    }

    pub fn start(&mut self) {
        self.phase = Phase::Driving;
        self.camera_mode_car = true;
    }

    pub fn end_route(&mut self) {
        self.request_gen = self.request_gen.saturating_add(1);
        self.directions_loading = false;
        self.phase = Phase::Idle;
        self.directions = None;
        self.directions_error = None;
        self.off_route.reset();
    }

    pub fn arrive(&mut self) {
        self.phase = Phase::Arrived;
        self.off_route.reset();
    }

    /// Returns true when the caller should refetch directions for the new active stop.
    pub fn on_stops_changed(&mut self, active_id: Option<&str>, has_driver_position: bool) -> bool {
        let previous = self.last_active_id.clone();
        self.last_active_id = active_id.map(str::to_string);
        if previous.is_none() || previous.as_deref() == active_id {
            return false;
        }
        if !matches!(self.phase, Phase::Driving | Phase::Arrived) {
            return false;
        }
        if active_id.is_none() {
            self.request_gen = self.request_gen.saturating_add(1);
            self.directions_loading = false;
            self.phase = Phase::Done;
            self.directions = None;
            self.off_route.reset();
            return false;
        }
        self.phase = Phase::Driving;
        has_driver_position
    }

    pub fn begin_fetch(
        &mut self,
        force: bool,
        dest_id: &str,
        from: LatLng,
        now_ms: i64,
    ) -> Option<u64> {
        if should_skip_directions(self.last_dedupe.as_ref(), dest_id, from, now_ms, force) {
            return None;
        }
        self.last_dedupe = Some(Dedupe {
            destination_id: dest_id.to_string(),
            position: from,
            timestamp_ms: now_ms,
        });
        self.request_gen = self.request_gen.saturating_add(1);
        self.directions_loading = true;
        self.directions_error = None;
        Some(self.request_gen)
    }

    pub fn finish_fetch_ok(&mut self, gen: u64, body: Value) {
        if gen != self.request_gen {
            return;
        }
        self.directions = Some(body);
        self.directions_loading = false;
    }

    pub fn finish_fetch_err(&mut self, gen: u64) {
        if gen != self.request_gen {
            return;
        }
        // Keep the last successful route; a blip should not blank the banner.
        self.directions_error = Some(DIRECTIONS_ERROR.to_string());
        self.directions_loading = false;
    }

    pub fn note_position(&mut self, position: LatLng) -> bool {
        let driving = self.phase == Phase::Driving;
        let distance_off = if driving {
            self.directions
                .as_ref()
                .and_then(|directions| progress_along(position, directions))
                .map(|progress| progress.distance_off_route)
        } else {
            None
        };
        self.off_route.observe(driving, distance_off)
    }
}

impl Default for Navigator {
    fn default() -> Self {
        Self::new()
    }
}

fn gps_coords(delivery: &Value) -> Option<(f64, f64)> {
    let gps = delivery.get("gpsLocation")?;
    let lat = gps.get("lat")?.as_f64()?;
    let lng = gps.get("lng")?.as_f64()?;
    Some((lat, lng))
}

fn cooler_task(task_type: &str) -> bool {
    let task = task_type.to_ascii_lowercase();
    task.contains("cooler") || task.contains("cold") || task.contains("chilled")
}

fn stop_note(delivery: &Value) -> String {
    let customer = delivery.get("customer");
    nonempty(customer.and_then(|c| c.get("specialInstructions")))
        .or_else(|| nonempty(delivery.get("specialInstructions")))
        .or_else(|| nonempty(delivery.get("notes")))
        .unwrap_or("")
        .to_string()
}

fn nonempty(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

fn lat_lng_value(value: &Value) -> Option<LatLng> {
    let latitude = value
        .get("latitude")
        .and_then(Value::as_f64)
        .or_else(|| value.get("lat").and_then(Value::as_f64))?;
    let longitude = value
        .get("longitude")
        .and_then(Value::as_f64)
        .or_else(|| value.get("lng").and_then(Value::as_f64))?;
    Some(LatLng {
        latitude,
        longitude,
    })
}

fn number_or_zero(value: Option<&Value>) -> f64 {
    value.and_then(Value::as_f64).unwrap_or(0.0)
}

fn step_at(steps: Option<&Vec<Value>>, into_leg: f64) -> (String, String) {
    let Some(steps) = steps else {
        return (String::new(), String::new());
    };
    if steps.is_empty() {
        return (String::new(), String::new());
    }
    let mut chosen = &steps[steps.len() - 1];
    let mut step_cum = 0.0;
    for step in steps {
        step_cum += number_or_zero(step.get("distanceMeters"));
        if step_cum > into_leg {
            chosen = step;
            break;
        }
    }
    let text = chosen
        .get("text")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let maneuver = chosen
        .get("maneuver")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    (text, maneuver)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::route_progress::nearest_point_on_polyline;

    fn ll(latitude: f64, longitude: f64) -> LatLng {
        LatLng {
            latitude,
            longitude,
        }
    }

    fn north_of(origin: LatLng, meters: f64) -> LatLng {
        const EARTH_RADIUS_M: f64 = 6_371_000.0;
        ll(
            origin.latitude + (meters / EARTH_RADIUS_M).to_degrees(),
            origin.longitude,
        )
    }

    fn sample_directions() -> Value {
        serde_json::json!({
            "polyline": [
                {"latitude": 0.0, "longitude": 0.0},
                {"latitude": 0.0, "longitude": 0.02}
            ],
            "legs": [{
                "distanceMeters": 10000,
                "durationSeconds": 400,
                "steps": [
                    {"distanceMeters": 50, "text": "Head east", "maneuver": ""},
                    {"distanceMeters": 9950, "text": "Arrive", "maneuver": "turn-right"}
                ]
            }]
        })
    }

    #[test]
    fn build_stops_skips_and_numbers_route_order() {
        let deliveries = vec![
            serde_json::json!({
                "_id": "delivered",
                "id": "delivered",
                "displayStatus": "delivered",
                "routeOrder": 0,
                "gpsLocation": {"lat": 1.0, "lng": 2.0}
            }),
            serde_json::json!({
                "_id": "no-coords",
                "id": "no-coords",
                "displayStatus": "pending",
                "routeOrder": 1,
                "gpsLocation": {"lat": "25.1", "lng": 55.0}
            }),
            serde_json::json!({
                "_id": "done",
                "id": "done",
                "displayStatus": "pending",
                "routeOrder": 9,
                "gpsLocation": {"lat": 3.0, "lng": 4.0}
            }),
            serde_json::json!({
                "_id": "a",
                "id": "a",
                "displayStatus": "pending",
                "routeOrder": 4,
                "taskType": "Chilled produce",
                "bagsAssigned": 1,
                "type": "Delivery",
                "customer": {"name": "Leila", "address": "Apt 1", "specialInstructions": "Gate"},
                "gpsLocation": {"lat": 25.1, "lng": 55.2}
            }),
            serde_json::json!({
                "_id": "b",
                "id": "b",
                "displayStatus": "pending",
                "type": "Task",
                "taskType": "Bag Collection",
                "bagsAssigned": null,
                "items": 3,
                "customerName": "Noor",
                "address": "Street 2",
                "notes": "Call",
                "gpsLocation": {"lat": 25.2, "lng": 55.3}
            }),
            serde_json::json!({
                "_id": "c",
                "id": "c",
                "displayStatus": "pending",
                "routeOrder": "2",
                "taskType": "paper",
                "bagsAssigned": 2,
                "gpsLocation": {"lat": 25.3, "lng": 55.4}
            }),
        ];
        let completed = vec!["done".to_string()];
        let stops = build_stops(&deliveries, &completed);
        let ids: Vec<&str> = stops.iter().map(|stop| stop.id.as_str()).collect();
        assert_eq!(ids, ["a", "b", "c"]);
        assert_eq!(stops[0].stop_number, 5);
        assert_eq!(stops[1].stop_number, 2);
        assert_eq!(stops[2].stop_number, 3);
        assert_eq!(stops[0].latitude, 25.1);
        assert_eq!(stops[0].longitude, 55.2);
        assert_eq!(stops[0].bags, 1);
        assert_eq!(stops[1].bags, 3);
        assert_eq!(stops[2].bags, 2);
        assert_eq!(stops[0].kind, "pending");
        assert_eq!(stops[1].kind, "collection");
        assert_eq!(stops[0].note, "Gate");
        assert_eq!(stops[1].note, "Call");
    }

    #[test]
    fn build_stops_cooler_task_type() {
        let deliveries = vec![
            serde_json::json!({
                "_id": "cold",
                "id": "cold",
                "displayStatus": "pending",
                "routeOrder": 0,
                "taskType": "COLD box",
                "gpsLocation": {"lat": 1.0, "lng": 2.0}
            }),
            serde_json::json!({
                "_id": "paper",
                "id": "paper",
                "displayStatus": "pending",
                "taskType": "standard",
                "gpsLocation": {"lat": 1.0, "lng": 2.0}
            }),
        ];
        let stops = build_stops(&deliveries, &[]);
        assert_eq!(stops[0].bag_type, "cooler");
        assert_eq!(stops[0].stop_number, 1);
        assert_eq!(stops[1].bag_type, "paper");
        assert_eq!(bag_tag_label(1, "cooler"), "❄ 1 cooler bag");
        assert_eq!(bag_tag_label(2, "paper"), "🛍 2 paper bags");
    }

    #[test]
    fn progress_selects_step_and_copies_off_route_distance() {
        let directions = sample_directions();
        let polyline = [ll(0.0, 0.0), ll(0.0, 0.02)];
        let near_start = ll(0.0001, 0.00005);
        let near_end = ll(0.001, 0.019);

        let start = progress_along(near_start, &directions).unwrap();
        let start_hit = nearest_point_on_polyline(&near_start, &polyline).unwrap();
        assert_eq!(start.leg_index, 0);
        assert_eq!(start.step_text, "Head east");
        assert_eq!(start.maneuver, "");
        assert_eq!(start.leg_duration_seconds, 400.0);
        assert_eq!(start.leg_distance_meters, 10000.0);
        assert_eq!(start.distance_off_route, start_hit.distance_off_route);
        assert!(start.distance_left_in_leg > start_hit.distance_travelled);

        let end = progress_along(near_end, &directions).unwrap();
        let end_hit = nearest_point_on_polyline(&near_end, &polyline).unwrap();
        assert_eq!(end.step_text, "Arrive");
        assert_eq!(end.maneuver, "turn-right");
        assert_eq!(end.distance_off_route, end_hit.distance_off_route);
        assert!(end.distance_off_route > 100.0);
        assert!(end.distance_left_in_leg < start.distance_left_in_leg);

        let lat_lng_keys = serde_json::json!({
            "polyline": [
                {"lat": 0.0, "lng": 0.0},
                {"lat": 0.0, "lng": 0.02}
            ],
            "legs": [{
                "distanceMeters": 10000,
                "durationSeconds": 400,
                "steps": [
                    {"distanceMeters": 50, "text": "Head east", "maneuver": ""},
                    {"distanceMeters": 9950, "text": "Arrive", "maneuver": "turn-right"}
                ]
            }]
        });
        assert_eq!(
            progress_along(near_start, &lat_lng_keys).unwrap().step_text,
            "Head east"
        );
    }

    #[test]
    fn dedupe_skips_same_destination_inside_cooldown() {
        let origin = ll(25.1, 55.2);
        let last = Dedupe {
            destination_id: "stop-a".to_string(),
            position: origin,
            timestamp_ms: 1_000,
        };
        let near = north_of(origin, 10.0);
        let far = north_of(origin, 30.0);
        assert!(should_skip_directions(
            Some(&last),
            "stop-a",
            near,
            2_000,
            false
        ));
        assert!(!should_skip_directions(
            Some(&last),
            "stop-a",
            near,
            2_000,
            true
        ));
        assert!(!should_skip_directions(
            Some(&last),
            "stop-a",
            far,
            2_000,
            false
        ));
        assert!(!should_skip_directions(
            Some(&last),
            "stop-a",
            near,
            10_000,
            false
        ));
        assert!(!should_skip_directions(
            Some(&last),
            "stop-b",
            near,
            2_000,
            false
        ));
        assert!(!should_skip_directions(None, "stop-a", near, 2_000, false));
    }

    #[test]
    fn off_route_second_sample_fires_then_close_resets() {
        let mut tracker = OffRouteTracker::new();
        assert!(!tracker.observe(true, Some(OFF_ROUTE_THRESHOLD_M + 1.0)));
        assert!(tracker.observe(true, Some(200.0)));
        assert!(!tracker.observe(true, Some(10.0)));
        assert!(!tracker.observe(true, Some(200.0)));
        assert!(tracker.observe(true, Some(200.0)));
        assert!(!tracker.observe(false, Some(400.0)));
        assert!(!tracker.observe(true, Some(400.0)));
        assert!(!tracker.observe(true, Some(OFF_ROUTE_THRESHOLD_M)));
        assert!(!tracker.observe(true, None));
    }

    #[test]
    fn maneuver_kind_checks_uturn_before_turns() {
        assert_eq!(maneuver_kind("turn-slight-left"), "left");
        assert_eq!(maneuver_kind("uturn-right"), "uturn");
        assert_eq!(maneuver_kind(""), "straight");
        assert_eq!(maneuver_kind("turn-right"), "right");
    }

    #[test]
    fn on_stops_changed_done_refetch_and_first_assignment() {
        let mut nav = Navigator::new();
        assert!(!nav.on_stops_changed(Some("A"), true));
        assert_eq!(nav.phase, Phase::Idle);
        assert_eq!(nav.last_active_id.as_deref(), Some("A"));

        nav.start();
        assert_eq!(nav.phase, Phase::Driving);
        assert!(nav.camera_mode_car);
        assert!(!nav.on_stops_changed(Some("A"), true));

        nav.directions = Some(serde_json::json!({"keep": true}));
        assert!(nav.on_stops_changed(Some("B"), true));
        assert_eq!(nav.phase, Phase::Driving);
        assert_eq!(nav.directions, Some(serde_json::json!({"keep": true})));

        nav.arrive();
        assert_eq!(nav.phase, Phase::Arrived);
        assert!(!nav.on_stops_changed(Some("C"), false));
        assert_eq!(nav.phase, Phase::Driving);

        let gen = nav.request_gen;
        assert!(!nav.on_stops_changed(None, true));
        assert_eq!(nav.phase, Phase::Done);
        assert!(nav.directions.is_none());
        assert!(nav.request_gen > gen);
        assert!(!nav.directions_loading);

        let mut idle = Navigator::new();
        idle.on_stops_changed(Some("A"), true);
        assert!(!idle.on_stops_changed(None, true));
        assert_eq!(idle.phase, Phase::Idle);
    }

    #[test]
    fn failed_fetch_keeps_previous_directions() {
        let origin = ll(25.0, 55.0);
        let mut nav = Navigator::new();
        nav.start();
        let first = nav.begin_fetch(true, "stop-a", origin, 0).unwrap();
        let body = serde_json::json!({"polyline": [{"lat": 1.0, "lng": 2.0}], "legs": []});
        nav.finish_fetch_ok(first, body.clone());
        assert!(!nav.directions_loading);

        let moved = north_of(origin, 40.0);
        let second = nav.begin_fetch(false, "stop-a", moved, 9_000).unwrap();
        assert!(nav.directions_loading);
        nav.finish_fetch_err(second);
        assert_eq!(nav.directions, Some(body.clone()));
        assert_eq!(
            nav.directions_error.as_deref(),
            Some("Could not load driving directions.")
        );
        assert!(!nav.directions_loading);

        nav.finish_fetch_ok(first, serde_json::json!({"stale": true}));
        assert_eq!(nav.directions, Some(body));
        assert!(nav.directions_error.is_some());

        let skipped_gen = nav.request_gen;
        assert!(nav
            .begin_fetch(false, "stop-a", north_of(moved, 10.0), 10_000)
            .is_none());
        assert_eq!(nav.request_gen, skipped_gen);

        let forced = nav.begin_fetch(true, "stop-a", moved, 10_500).unwrap();
        nav.end_route();
        nav.finish_fetch_ok(forced, serde_json::json!({"late": true}));
        assert_eq!(nav.phase, Phase::Idle);
        assert!(nav.directions.is_none());
        assert!(nav.directions_error.is_none());
        assert!(!nav.directions_loading);
    }

    #[test]
    fn eta_seconds_floors_speed_at_four_meters_per_second() {
        assert_eq!(eta_seconds(1000.0, 1000.0, 100.0), 100.0);
        assert_eq!(eta_seconds(1000.0, 100.0, 100.0), 250.0);
    }

    #[test]
    fn direction_points_are_origin_plus_active_stop_only() {
        let stop = Stop {
            delivery: serde_json::json!({}),
            id: "a".to_string(),
            stop_number: 1,
            name: "Leila".to_string(),
            addr: "Apt".to_string(),
            latitude: 25.2,
            longitude: 55.3,
            bags: 1,
            bag_type: "paper".to_string(),
            kind: "pending".to_string(),
            note: String::new(),
        };
        let points = direction_points(ll(25.0, 55.0), &stop);
        assert_eq!(
            points,
            serde_json::json!({
                "points": [
                    {"lat": 25.0, "lng": 55.0},
                    {"lat": 25.2, "lng": 55.3}
                ]
            })
        );
    }

    #[test]
    fn note_position_refetches_after_two_off_route_fixes() {
        let mut nav = Navigator::new();
        nav.start();
        nav.directions = Some(sample_directions());
        let off = north_of(ll(0.0, 0.01), 200.0);
        assert!(!nav.note_position(off));
        assert!(nav.note_position(off));
        nav.arrive();
        assert!(!nav.note_position(off));
    }
}
