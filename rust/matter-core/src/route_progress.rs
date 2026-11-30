//! Pure route geometry. Segment projection is equirectangular around the segment start.

use std::f64::consts::PI;

const EARTH_RADIUS_M: f64 = 6_371_000.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LatLng {
    pub latitude: f64,
    pub longitude: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PolylineMatch {
    pub point: LatLng,
    pub distance_travelled: f64,
    pub distance_off_route: f64,
}

struct SegmentProjection {
    point: LatLng,
    distance_along_segment: f64,
    distance_to_polyline: f64,
}

fn to_rad(degrees: f64) -> f64 {
    degrees * PI / 180.0
}

/// `Math.round`: halves go toward +∞.
fn js_round(n: f64) -> f64 {
    let floor = n.floor();
    let frac = n - floor;
    if frac >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

pub fn distance_meters(a: &LatLng, b: &LatLng) -> f64 {
    let d_lat = to_rad(b.latitude - a.latitude);
    let d_lng = to_rad(b.longitude - a.longitude);
    let sin_d_lat = (d_lat / 2.0).sin();
    let sin_d_lng = (d_lng / 2.0).sin();
    let x = sin_d_lat * sin_d_lat
        + to_rad(a.latitude).cos() * to_rad(b.latitude).cos() * sin_d_lng * sin_d_lng;
    2.0 * EARTH_RADIUS_M * x.sqrt().asin()
}

pub fn bearing(a: &LatLng, b: &LatLng) -> f64 {
    let y = to_rad(b.longitude - a.longitude).sin() * to_rad(b.latitude).cos();
    let x = to_rad(a.latitude).cos() * to_rad(b.latitude).sin()
        - to_rad(a.latitude).sin()
            * to_rad(b.latitude).cos()
            * to_rad(b.longitude - a.longitude).cos();
    let degrees = y.atan2(x) * 180.0 / PI;
    (degrees + 360.0) % 360.0
}

/// Cumulative meters at each vertex. Index 0 is 0. An empty list still returns `[0]`.
pub fn cumulative_distances(points: &[LatLng]) -> Vec<f64> {
    let mut cumulative = Vec::with_capacity(points.len().max(1));
    cumulative.push(0.0);
    for index in 1..points.len() {
        let next = cumulative[index - 1] + distance_meters(&points[index - 1], &points[index]);
        cumulative.push(next);
    }
    cumulative
}

pub fn nearest_point_on_polyline(position: &LatLng, polyline: &[LatLng]) -> Option<PolylineMatch> {
    if polyline.len() < 2 {
        return None;
    }
    let cumulative = cumulative_distances(polyline);
    let mut best: Option<PolylineMatch> = None;
    for index in 1..polyline.len() {
        let projected = project_onto_segment(position, &polyline[index - 1], &polyline[index]);
        let closer = match &best {
            None => true,
            Some(current) => projected.distance_to_polyline < current.distance_off_route,
        };
        if closer {
            best = Some(PolylineMatch {
                point: projected.point,
                distance_travelled: cumulative[index - 1] + projected.distance_along_segment,
                distance_off_route: projected.distance_to_polyline,
            });
        }
    }
    best
}

fn project_onto_segment(position: &LatLng, a: &LatLng, b: &LatLng) -> SegmentProjection {
    let seg_len = distance_meters(a, b);
    if seg_len == 0.0 {
        return SegmentProjection {
            point: *a,
            distance_along_segment: 0.0,
            distance_to_polyline: distance_meters(position, a),
        };
    }

    let to_xy = |point: &LatLng| {
        let x = to_rad(point.longitude - a.longitude) * to_rad(a.latitude).cos() * EARTH_RADIUS_M;
        let y = to_rad(point.latitude - a.latitude) * EARTH_RADIUS_M;
        (x, y)
    };
    let (bx, by) = to_xy(b);
    let (px, py) = to_xy(position);
    let mut ab_len_sq = bx * bx + by * by;
    if ab_len_sq == 0.0 {
        ab_len_sq = 1.0;
    }
    let mut t = (px * bx + py * by) / ab_len_sq;
    if t < 0.0 {
        t = 0.0;
    } else if t > 1.0 {
        t = 1.0;
    }
    let proj_x = bx * t;
    let proj_y = by * t;
    SegmentProjection {
        point: LatLng {
            latitude: a.latitude + (b.latitude - a.latitude) * t,
            longitude: a.longitude + (b.longitude - a.longitude) * t,
        },
        distance_along_segment: seg_len * t,
        distance_to_polyline: (px - proj_x).hypot(py - proj_y),
    }
}

pub fn format_distance(meters: f64) -> String {
    if meters >= 1000.0 {
        format!("{:.1} km", meters / 1000.0)
    } else {
        let rounded = js_round(meters / 10.0) * 10.0;
        format!("{} m", rounded as i64)
    }
}

pub fn format_minutes(seconds: f64) -> String {
    let rounded = js_round(seconds / 60.0);
    let minutes = if rounded < 1.0 { 1i64 } else { rounded as i64 };
    format!("{minutes} min")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ll(latitude: f64, longitude: f64) -> LatLng {
        LatLng {
            latitude,
            longitude,
        }
    }

    /// Jest `toBeCloseTo(expected, digits)`: absolute error under `0.5 * 10^-digits`.
    fn assert_close(actual: f64, expected: f64, digits: i32) {
        let eps = 0.5 * 10f64.powi(-digits);
        assert!(
            (actual - expected).abs() < eps,
            "expected {expected} ± {eps}, got {actual}"
        );
    }

    #[test]
    fn distance_meters_returns_0_for_identical_points() {
        let point = ll(25.2, 55.27);
        assert_eq!(distance_meters(&point, &point), 0.0);
    }

    #[test]
    fn distance_meters_one_degree_longitude_at_equator() {
        let distance = distance_meters(&ll(0.0, 0.0), &ll(0.0, 1.0));
        assert_close(distance, 111_194.93, 1);
    }

    #[test]
    fn distance_meters_is_symmetric() {
        let a = ll(25.1972, 55.2744);
        let b = ll(25.199, 55.277);
        assert_close(distance_meters(&a, &b), distance_meters(&b, &a), 6);
    }

    #[test]
    fn distance_meters_dubai_scale() {
        let distance = distance_meters(&ll(25.1972, 55.2744), &ll(25.199, 55.277));
        assert_close(distance, 329.38, 1);
    }

    #[test]
    fn bearing_cardinal_directions() {
        assert_close(bearing(&ll(0.0, 0.0), &ll(1.0, 0.0)), 0.0, 6);
        assert_close(bearing(&ll(0.0, 0.0), &ll(0.0, 1.0)), 90.0, 6);
        assert_close(bearing(&ll(0.0, 0.0), &ll(-1.0, 0.0)), 180.0, 6);
        assert_close(bearing(&ll(0.0, 0.0), &ll(0.0, -1.0)), 270.0, 6);
    }

    #[test]
    fn cumulative_distances_starts_at_0_and_accumulates() {
        let points = [ll(0.0, 0.0), ll(0.0, 1.0), ll(0.0, 2.0)];
        let cumulative = cumulative_distances(&points);
        assert_eq!(cumulative[0], 0.0);
        assert_close(cumulative[1], 111_194.93, 1);
        assert_close(cumulative[2], 222_389.85, 1);
    }

    #[test]
    fn nearest_point_returns_null_for_fewer_than_two_points() {
        assert!(nearest_point_on_polyline(&ll(0.0, 0.0), &[ll(0.0, 0.0)]).is_none());
    }

    #[test]
    fn nearest_point_projects_driver_slightly_off_route() {
        let polyline = [ll(0.0, 0.0), ll(0.0, 1.0)];
        let result = nearest_point_on_polyline(&ll(0.001, 0.5), &polyline).unwrap();
        assert_close(result.point.longitude, 0.5, 6);
        assert_close(result.point.latitude, 0.0, 6);
        assert_close(result.distance_travelled, 55_597.46, 1);
        assert_close(result.distance_off_route, 111.19, 1);
    }

    #[test]
    fn nearest_point_clamps_to_start_when_behind() {
        let polyline = [ll(0.0, 0.0), ll(0.0, 1.0)];
        let result = nearest_point_on_polyline(&ll(0.0, 0.0), &polyline).unwrap();
        assert_eq!(result.distance_travelled, 0.0);
        assert_eq!(result.distance_off_route, 0.0);
    }

    #[test]
    fn nearest_point_clamps_to_end_when_past() {
        let polyline = [ll(0.0, 0.0), ll(0.0, 1.0)];
        let result = nearest_point_on_polyline(&ll(0.0, 2.0), &polyline).unwrap();
        assert_close(result.point.longitude, 1.0, 6);
        assert_close(result.distance_travelled, 111_194.93, 1);
    }

    #[test]
    fn format_distance_rounds_and_switches_to_km() {
        assert_eq!(format_distance(234.0), "230 m");
        assert_eq!(format_distance(25.0), "30 m");
        assert_eq!(format_distance(1500.0), "1.5 km");
        assert_eq!(format_distance(17_000.0), "17.0 km");
    }

    #[test]
    fn format_minutes_rounds_with_a_one_minute_floor() {
        assert_eq!(format_minutes(90.0), "2 min");
        assert_eq!(format_minutes(10.0), "1 min");
        assert_eq!(format_minutes(0.0), "1 min");
    }
}
