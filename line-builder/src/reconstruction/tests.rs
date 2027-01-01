use super::*;

const NOW: u32 = 1_000_000;
fn point(x: f64, y: f64) -> Point {
    Point(11. + x / 72300., 49.45 + y / 111200.)
}

fn trip(points: &[Point], age: u32) -> Vec<Observation> {
    points
        .iter()
        .enumerate()
        .map(|(i, &p)| Observation {
            p,
            time: NOW - age - 500 + i as u32 * 15,
            ..Default::default()
        })
        .collect()
}

fn traces_for(path: &[Point], n: u64) -> Trips {
    (0..n).map(|id| (id, trip(path, 0))).collect()
}

fn road(offset: f64) -> Vec<Point> {
    (0..=16)
        .map(|i| {
            point(
                i as f64 * 40.,
                if (4..=12).contains(&i) { offset } else { 0. },
            )
        })
        .collect()
}

fn simulate(mode: Mode, trips: Trips) -> Analysis {
    build(
        mode,
        vec![road(0.)],
        BTreeMap::from([("H".into(), trips)]),
        NOW,
        None,
    )
}

#[test]
fn metro_never_uses_gps_and_tram_preserves_small_offsets() {
    let metro = simulate(Mode::UBahn, traces_for(&road(300.), 15));
    assert_eq!(metro.routes[0].points, road(0.));
    assert!(metro.directions["H"].clusters.is_empty());
    assert!(!metro.directions["H"].gps.is_empty());
    for (offset, n) in [(85., 20), (160., 7)] {
        let tram = simulate(Mode::Tram, traces_for(&road(offset), n));
        assert_eq!(tram.routes[0].points, road(0.));
    }
}

#[test]
fn tram_splices_only_bounded_confirmed_excursions_in_either_direction() {
    let mut path = road(150.);
    for _ in 0..2 {
        let result = simulate(Mode::Tram, traces_for(&path, 10));
        assert_eq!(result.routes[0].points.first(), road(0.).first());
        assert_eq!(result.routes[0].points.last(), road(0.).last());
        assert!(result.routes[0].points.contains(&path[8].rounded()));
        assert!(result.directions["H"]
            .clusters
            .iter()
            .any(|c| c.reason == "detour"));
        path.reverse();
    }
    let short = simulate(Mode::Tram, traces_for(&path[..12], 10));
    assert_eq!(short.routes[0].points, road(0.));
}

#[test]
fn repeated_positions_and_two_trips_cannot_override_the_original() {
    let mut trips = traces_for(&road(160.), 2);
    let first = trips.get_mut(&0).unwrap();
    for i in 1..12 {
        first.push(Observation {
            p: point(0., 0.),
            time: NOW - 500 + i,
            ..Default::default()
        });
    }
    let result = simulate(Mode::Bus, trips);
    assert_eq!(result.routes[0].points, road(0.));
    assert!(result.directions["H"].clusters.iter().all(|c| c.votes <= 2));
}

#[test]
fn recent_diversion_beats_history_and_influence_is_traceable() {
    let path = road(180.);
    let mut trips = traces_for(&path, 4);
    for id in 4..70 {
        trips.insert(id, trip(&road(0.), 100_000));
    }
    let result = simulate(Mode::Bus, trips);
    let h = &result.directions["H"];
    assert!(result.routes[0].points.contains(&path[8].rounded()));
    for (id, c) in h.clusters.iter().enumerate() {
        assert_eq!(c.recent, 4);
        // Shared sections retain older votes. The diversion is purely recent.
        if c.center == path[8].rounded() {
            assert_eq!(c.votes, 4);
        }
        assert_eq!(
            h.gps.iter().filter(|(_, cid, _)| *cid == Some(id)).count(),
            c.votes
        );
        assert_eq!(c.reason, "bus");
        assert!(result.routes[0].points.contains(&c.center));
    }
}

#[test]
fn age_is_per_observation_and_the_window_is_exactly_seven_days() {
    let ages = [7 * DAY, 7 * DAY - 1, DAY, DAY - 1, 0];
    let mut trip: Vec<_> = ages
        .iter()
        .enumerate()
        .map(|(i, age)| Observation {
            p: point(i as f64 * 10., 0.),
            time: NOW - age,
            ..Default::default()
        })
        .collect();
    trip.push(Observation {
        p: point(60., 0.),
        time: NOW + 1,
        ..Default::default()
    });
    let result = simulate(Mode::Bus, Trips::from([(0, trip)]));
    let days: Vec<_> = result.directions["H"].gps.iter().map(|g| g.2).collect();
    assert_eq!(days, [6, 1, 0, 0]);
}

#[test]
fn half_life_applies_to_cluster_center_and_spread() {
    let mut trips = traces_for(&road(0.), 3);
    for id in 3..6 {
        trips.insert(id, trip(&road(24.), DAY));
    }
    let result = simulate(Mode::Bus, trips);
    let c = result.directions["H"]
        .clusters
        .iter()
        .find(|c| c.center.distance(point(320., 8.)) < 0.2)
        .unwrap();
    assert_eq!((c.votes, c.recent, c.spread), (6, 3, 11));
}

#[test]
fn weighted_support_picks_the_newer_of_two_confirmed_corridors() {
    let mut data = Direction::default();
    let mut votes = vec![];
    for (day, y, n) in [(1, 0., 3), (3, 80., 9), (0, 160., 2)] {
        for _ in 0..n {
            let p = point(0., y);
            votes.push(Vote {
                p,
                day,
                index: data.gps.len(),
                offset: 0.,
            });
            data.gps.push((p, None, day));
        }
    }
    let c = cluster(&votes, &[], &mut data, 3);
    assert_eq!(c.center, point(0., 0.));
    assert_eq!(c.votes, 3);
}

#[test]
fn no_baseline_keeps_directions_separate_and_breaks_long_gaps() {
    let mut points = road(0.);
    points.drain(4..15);
    let mut reverse = road(100.);
    reverse.reverse();
    let result = build(
        Mode::Bus,
        vec![],
        BTreeMap::from([
            ("H".into(), traces_for(&points, 4)),
            ("R".into(), traces_for(&reverse, 4)),
        ]),
        NOW,
        None,
    );
    let r = result
        .routes
        .iter()
        .find(|r| r.direction.as_deref() == Some("R"))
        .unwrap();
    assert!(r.points.first().unwrap().0 > r.points.last().unwrap().0);
    assert!(result
        .routes
        .iter()
        .all(|r| r.points.windows(2).all(|p| p[0].distance(p[1]) <= 450.)));
}

#[test]
fn bridge_uses_actual_vag_vertices_and_rejects_unrelated_branches() {
    let points = road(30.);
    let path = Path::new(&points);
    assert!(path.bridge(points[14], points[2], false).is_none());
    let bridge = path.bridge(points[14], points[2], true).unwrap();
    assert!(bridge.contains(&points[7]));
    assert!(bridge.first().unwrap().0 > bridge.last().unwrap().0);
    assert!(path.bridge(points[0], point(400., 200.), true).is_none());
}
