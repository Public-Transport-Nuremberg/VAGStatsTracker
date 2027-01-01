use super::*;
use crate::{geometry::Point, reconstruction::Observation};

fn point(x: f64) -> Point {
    Point(11. + x / 72300., 49.45)
}
fn route() -> Matched {
    Matched {
        points: vec![point(0.), point(100.), point(200.)],
        limits: vec![None; 2],
        signals: vec![(1, 123)],
        ..Default::default()
    }
}
fn observation(x: f64, time: u32, previous: u32) -> Observation {
    Observation {
        p: point(x),
        time,
        previous,
        at_stop: false,
        current_stop: 1,
        next_stop: 2,
        next_station: 2,
        service_day: 0,
    }
}

#[test]
fn repeated_unlinked_fix_cannot_start_a_speed_sample() {
    let trip = vec![
        observation(0., 100, 0),
        observation(0., 150, 0),
        observation(100., 154, 150),
        observation(200., 166, 154),
    ];
    let profile = Profile::measure(&route(), &Trips::from([(1, trip)]), 500);
    assert!(profile.sections[0].speed.is_none());
    assert_eq!(profile.sections[1].speed.as_ref().unwrap().p99, 30.);
}

#[test]
fn weighted_p99_ignores_a_rare_speed_spike() {
    let mut samples = vec![(30., 64.); 25];
    samples.push((99., 1.));
    let result = stats(&mut samples).unwrap();
    assert_eq!(result.p99, 30.);
    assert_eq!(result.max, 99.);
    samples.last_mut().unwrap().1 = 64.;
    assert_eq!(stats(&mut samples).unwrap().p99, 99.);
}

#[test]
fn staggered_trips_resolve_local_speeds_from_overlapping_intervals() {
    let mut trips = Trips::new();
    // 18 km/h then 36 km/h. None of the trips reports the boundary itself.
    for i in 0..30 {
        let (x, y, seconds) = match i % 3 {
            0 => (0., 200., 30),
            1 => (0., 120., 22),
            _ => (60., 200., 18),
        };
        trips.insert(
            i,
            vec![observation(x, 100, 0), observation(y, 100 + seconds, 100)],
        );
    }
    let p = Profile::measure(&route(), &trips, 500);
    assert!((p.sections[0].fitted.unwrap() - 18.).abs() < 2.);
    assert!((p.sections[1].fitted.unwrap() - 36.).abs() < 4.);
    assert_eq!(p.sections[0].trips, 30);
    assert_eq!(p.signals[0].passes, 30);
    assert_eq!(p.signals[0].expected_seconds, None);
    assert!((p.curve.last().unwrap().1 - 30.).abs() < 1.);
}

#[test]
fn speed_limit_caps_fitted_values_but_keeps_interval_stats() {
    let mut r = route();
    r.limits = vec![Some(30), Some(50)];
    let trips = (0..8)
        .map(|i| {
            (
                i,
                vec![observation(0., 100, 0), observation(200., 112, 100)],
            )
        })
        .collect();
    let p = Profile::measure(&r, &trips, 500);
    assert_eq!(p.sections[0].fitted, Some(30.));
    assert_eq!(p.sections[1].fitted, Some(50.));
    assert_eq!(p.sections[0].speed.as_ref().unwrap().avg, 60.);
}

#[test]
fn separates_signal_delay_from_travel_by_comparing_independent_trips() {
    let mut trips = Trips::new();
    for i in 0..60 {
        let (x, y, seconds) = match i % 3 {
            0 => (20., 180., 26),
            1 => (0., 90., 9),
            _ => (110., 200., 9),
        };
        trips.insert(
            i,
            vec![observation(x, 100, 0), observation(y, 100 + seconds, 100)],
        );
    }
    let p = Profile::measure(&route(), &trips, 500);
    assert_eq!(p.signals[0].comparison_trips, 20);
    assert_eq!(p.signals[0].crossing_delay, Some(10.));
    assert!(p.signals[0].wait.is_none());
    assert!((p.curve.last().unwrap().1 - 30.).abs() < 1.5);
}

#[test]
fn only_confirmed_waits_affect_the_time_curve() {
    let mut trips = Trips::new();
    for i in 0..12 {
        let mut obs = vec![observation(0., 100, 0), observation(90., 110, 100)];
        if i < 6 {
            let mut dwell = observation(91., 130, 110);
            if i == 3 {
                dwell.at_stop = true;
            }
            if i == 4 {
                dwell.previous = 0;
            }
            if i == 5 {
                dwell.next_stop = 3;
            }
            obs.push(dwell);
        }
        let last = obs.last().unwrap().time;
        obs.push(observation(180., last + 10, last));
        trips.insert(i, obs);
    }
    let p = Profile::measure(&route(), &trips, 500);
    let s = &p.signals[0];
    assert_eq!(s.passes, 12);
    assert_eq!(s.wait.as_ref().unwrap().samples, 3);
    assert_eq!(s.expected_seconds, Some(5.));
    let moving: f64 = p.sections.iter().map(|s| s.seconds.unwrap()).sum();
    assert!((moving + 5. - p.curve.last().unwrap().1).abs() < 0.001);
    assert!(p
        .curve
        .windows(2)
        .any(|p| p[0].0 == p[1].0 && (p[1].1 - p[0].1 - 5.).abs() < 0.001));
}

#[test]
fn stale_and_unmatched_intervals_do_not_create_speeds() {
    let trips = Trips::from([(
        1,
        vec![
            observation(0., 100, 0),
            observation(60., 110, 0),
            observation(160., 120, 110),
        ],
    )]);
    let mut r = route();
    r.unmatched.push(1);
    let p = Profile::measure(&r, &trips, 500);
    assert!(p.sections.iter().all(|s| s.speed.is_none()));
    assert!(p
        .sections
        .iter()
        .all(|s| s.seconds.is_none() && s.fallback_kmh.is_none()));
    assert!(p.curve.is_empty());
}

#[test]
fn unmeasured_segment_reports_the_interpolation_fallback_separately() {
    let trips = (0..5)
        .map(|id| {
            (
                id,
                vec![observation(0., 100, 0), observation(100., 120, 100)],
            )
        })
        .collect();
    let p = Profile::measure(&route(), &trips, 500);
    assert_eq!(p.sections[0].fitted, Some(18.));
    assert_eq!(p.sections[1].fitted, None);
    assert_eq!(p.sections[1].fallback_kmh, Some(18.));
    assert!((p.sections[1].seconds.unwrap() - 20.).abs() < 0.001);
}
