use super::*;
use osmpbfreader::{NodeId, Ref, RelationId, WayId};

fn point(x: f64, y: f64) -> Point {
    Point(11. + x / 72300., 49.45 + y / 111200.)
}

fn junction() -> Network {
    let mut net = Network::default();
    for (id, p) in [
        (1, point(0., -180.)),
        (2, point(0., 0.)),
        (3, point(0., 180.)),
        (4, point(-180., 0.)),
    ] {
        net.nodes.insert(id, p);
    }
    for (from, to, way) in [(1, 2, 10), (3, 2, 20), (2, 4, 30)] {
        net.edge(from, to, way, true, Some(30));
    }
    net.signals.insert(2, 0);
    net
}

#[test]
fn tram_ends_need_current_trips_in_both_directions_and_connected_tracks() {
    use crate::reconstruction::{build, Mode, Observation, Trips};
    use std::collections::BTreeMap;
    let mut tracks = Network::default();
    let full: Vec<_> = (-6..=14).map(|i| point(i as f64 * 70., 0.)).collect();
    let original = full[6..=14].to_vec();
    for (i, p) in full.iter().enumerate() {
        tracks.nodes.insert(i as i64, *p);
        if i > 0 {
            tracks.edge(i as i64 - 1, i as i64, 1, true, None);
            tracks.edge(i as i64, i as i64 - 1, 1, false, None);
        }
    }
    let trips = |reverse: bool, n: u64, age: u32| -> Trips {
        let mut points = full.clone();
        if reverse {
            points.reverse();
        }
        (0..n)
            .map(|id| {
                (
                    id,
                    points
                        .iter()
                        .enumerate()
                        .map(|(i, &p)| Observation {
                            time: 200000 - age + i as u32 * 10,
                            p,
                            ..Default::default()
                        })
                        .collect(),
                )
            })
            .collect()
    };
    let empty = Network::default();
    for (graph, n, age, expected) in [
        (&tracks, 8, 0, true),
        (&tracks, 7, 0, false),
        (&tracks, 8, 86400, false),
        (&empty, 8, 0, false),
    ] {
        let data = build(
            Mode::Tram,
            vec![original.clone()],
            BTreeMap::from([
                ("H".into(), trips(false, 10, 0)),
                ("R".into(), trips(true, n, age)),
            ]),
            200300,
            Some(graph),
        );
        let summary = data.routes[0].summary();
        let points: Vec<Point> = serde_json::from_value(summary["points"].clone()).unwrap();
        if expected {
            assert!(points[0].distance(full[0]) < 1.);
            assert!(points.last().unwrap().distance(*full.last().unwrap()) < 1.);
            assert!(points.contains(&original[4].rounded()));
        } else {
            assert!(points[0].distance(original[0]) < 1.);
            assert!(points.last().unwrap().distance(*original.last().unwrap()) < 1.);
            assert!(points
                .iter()
                .all(|&p| Path::new(&original).project(p).distance < 1.));
        }
    }
}

#[test]
fn tram_tracks_keep_both_halves_of_each_loop_and_reject_cross_turns() {
    let mut tracks = Network {
        tram: true,
        ..Default::default()
    };
    // Two parallel tracks, running east and west, and two half-circle turns.
    let mut ring = vec![];
    for (x, start) in [(500., -90.), (0., 90.)] {
        for i in 0..=8 {
            let angle = (start + i as f64 * 22.5).to_radians();
            ring.push(point(x + 20. * angle.cos(), 20. * angle.sin()));
        }
    }
    for (i, &p) in ring.iter().enumerate() {
        tracks.nodes.insert(i as i64, p);
    }
    for i in 0..ring.len() {
        tracks.edge(i as i64, ((i + 1) % ring.len()) as i64, 1, true, None);
    }
    let ends = [ring[13], ring[4]];
    let path = Path::new(&ends);
    let [east, west] = tracks.rotation(ends, &path, [&[], &[]]).unwrap();
    assert_eq!(east[0], *west.last().unwrap());
    assert_eq!(west[0], *east.last().unwrap());
    for q in ring {
        assert!(east.contains(&q.rounded()) || west.contains(&q.rounded()));
    }
    assert!(Path::new(&east).project(point(250., -20.)).distance < 0.1);
    assert!(Path::new(&west).project(point(250., 20.)).distance < 0.1);
    let mut crossing = junction();
    crossing.tram = true;
    assert!(!crossing.allowed(crossing.edges[0], crossing.edges[2]));
}

#[test]
fn a_gap_must_follow_the_direction_of_the_road() {
    let graph = junction();
    let a = point(0., -155.);
    let b = point(-155., 0.);
    let connection = graph.connection(a, b).unwrap();
    assert!(connection.contains(&point(0., 0.)));
    assert!(graph.connection(b, a).is_none());
}

#[test]
fn short_break_can_follow_a_longer_supported_turning_loop() {
    let road = [
        point(-100., 0.),
        point(0., 0.),
        point(0., 80.),
        point(120., 80.),
        point(120., 0.),
        point(220., 0.),
    ];
    let mut graph = Network::default();
    for (i, &p) in road.iter().enumerate() {
        graph.nodes.insert(i as i64, p);
        if i > 0 {
            graph.edge(i as i64 - 1, i as i64, 1, true, Some(30));
        }
    }
    let anchors = [road[0], road[1], road[4], road[5]];
    let old = graph.match_route(&anchors);
    assert_eq!(old.unmatched, [old.anchors[1]]);
    assert!(graph.close_gap(&anchors, &old, &[]).is_none());
    let fixed = graph
        .close_gap(&anchors, &old, &[Path::new(&road)])
        .unwrap();
    assert!(fixed.unmatched.is_empty());
    assert!(road.iter().all(|p| fixed.points.contains(&p.rounded())));
}

#[test]
fn next_stop_disambiguates_parallel_lanes_only_with_two_witnesses() {
    use crate::reconstruction::{build, Mode, Observation, Trips};
    use std::collections::BTreeMap;

    let mut graph = Network::default();
    let a = point(0., 0.);
    let b = point(300., 0.);
    let road = [point(-350., 10.), point(300., 10.), point(300., 310.)];
    for (i, p) in [a, b, road[0], road[1], road[2]].into_iter().enumerate() {
        graph.nodes.insert(i as i64, p);
    }
    graph.edge(0, 1, 1, true, None);
    graph.edge(2, 3, 2, true, None);
    graph.edge(3, 4, 2, true, None);
    // The nearest lane ends at b. VAG projects b onto the return leg.
    let vag = vec![
        road[0],
        road[1],
        road[2],
        point(500., 310.),
        point(500., 0.),
        b,
    ];
    assert!(Path::new(&vag).bridge(a, b, true).is_none());
    for (offset, expected) in [(30., 2), (60., 0)] {
        let mut trips = Trips::new();
        for id in 0..4 {
            let witness = if id < 2 {
                point(100., 30.)
            } else {
                point(200., offset)
            };
            let fixes = [
                road[0],
                point(-180., 10.),
                a,
                witness,
                b,
                point(300., 150.),
                road[2],
            ];
            trips.insert(
                id,
                fixes
                    .into_iter()
                    .enumerate()
                    .map(|(i, p)| Observation {
                        time: 100 + i as u32 * 20,
                        p,
                        ..Default::default()
                    })
                    .collect(),
            );
        }
        let result = build(
            Mode::Bus,
            vec![vag.clone()],
            BTreeMap::from([("H".into(), trips)]),
            300,
            Some(&graph),
        );
        let data = serde_json::to_value(&result.directions["H"]).unwrap();
        let count = data["clusters"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|c| c["reason"] == "corridor")
            .count();
        assert_eq!(count, expected);
        assert_eq!(result.routes.len(), if expected > 0 { 1 } else { 2 });
    }
}

#[test]
fn sparse_fixes_confirm_a_directed_gap_without_becoming_anchors() {
    use crate::reconstruction::{build, Mode, Observation, Trips};
    use std::collections::BTreeMap;
    let mut graph = Network::default();
    graph.nodes.insert(1, point(0., 0.));
    graph.nodes.insert(2, point(600., 0.));
    graph.edge(1, 2, 1, true, Some(30));
    for y in [5., 60.] {
        let mut trips = Trips::new();
        // The middle position is supplied by only two of four trips.
        // Only two trips report both gap anchors consecutively.
        for id in 0..4 {
            let mut points = vec![point(10., 0.), point(70., 0.), point(130., 0.)];
            if id < 2 {
                points.push(point(260., y));
            }
            points.extend([point(415., 0.), point(475., 0.), point(535., 0.)]);
            trips.insert(
                id,
                points
                    .into_iter()
                    .enumerate()
                    .map(|(i, p)| Observation {
                        time: 100 + i as u32 * 20,
                        p,
                        ..Default::default()
                    })
                    .collect(),
            );
        }
        let result = build(
            Mode::Bus,
            vec![],
            BTreeMap::from([("R".into(), trips)]),
            300,
            Some(&graph),
        );
        assert_eq!(result.routes.len(), if y == 5. { 1 } else { 2 });
        let data = serde_json::to_value(&result.directions["R"]).unwrap();
        let weak = data["clusters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["votes"] == 2)
            .unwrap();
        assert_eq!(weak["reason"], if y == 5. { "corridor" } else { "support" });
        assert!(weak["matched"].is_null());
    }
}

#[test]
fn terminal_approach_uses_arrival_fixes_and_exact_departure_platform() {
    use crate::reconstruction::{build, Mode, Observation, Trips};
    use std::collections::BTreeMap;
    let mut graph = Network::default();
    let road = [
        point(300., 0.),
        point(200., 0.),
        point(85., 0.),
        point(0., 0.),
        point(0., -70.),
        point(85., -70.),
    ];
    for (i, p) in road.iter().enumerate() {
        graph.nodes.insert(i as i64, *p);
        if i > 0 {
            graph.edge(i as i64 - 1, i as i64, 1, true, Some(30));
        }
    }
    // The dominant trace stops short. Other arrivals establish the bend,
    // while stationary departures identify the destination platform.
    let mut arrivals = Trips::new();
    for id in 0..20 {
        let last = if id < 14 {
            2
        } else if id < 17 {
            3
        } else {
            4
        };
        let points = [road[0], road[1], road[last]];
        arrivals.insert(
            id,
            points
                .iter()
                .enumerate()
                .map(|(i, &p)| Observation {
                    time: 100 + i as u32 * 30,
                    p,
                    next_stop: 7,
                    ..Default::default()
                })
                .collect(),
        );
    }
    for platform in [7, 14] {
        let departures: Trips = (0..4)
            .map(|id| {
                (
                    id,
                    vec![Observation {
                        time: 100,
                        p: road[5],
                        current_stop: platform,
                        at_stop: true,
                        ..Default::default()
                    }],
                )
            })
            .collect();
        let data = build(
            Mode::Bus,
            vec![],
            BTreeMap::from([("R".into(), arrivals.clone()), ("H".into(), departures)]),
            200,
            Some(&graph),
        );
        let summary = data.routes[0].summary();
        let points: Vec<Point> = serde_json::from_value(summary["points"].clone()).unwrap();
        if platform == 7 {
            assert!(points.contains(&road[3].rounded()));
            assert!(points.contains(&road[4].rounded()));
            assert!(points.last().unwrap().distance(road[5]) < 1.);
        } else {
            assert!(points.last().unwrap().distance(road[2]) < 1.);
        }
    }
}

#[test]
fn both_approaches_reach_the_junction_before_turning_west() {
    let graph = junction();
    for y in [-120., 100.] {
        let path = graph.match_route(&[point(2., y), point(-110., -3.)]);
        assert!(path.unmatched.is_empty());
        assert_eq!(path.signals.len(), 1);
        assert_eq!(path.points[path.signals[0].0], point(0., 0.));
        assert_eq!(path.points.len(), path.limits.len() + 1);
        assert!(path.points.windows(2).all(|p| p[0].distance(p[1]) < 46.));
        assert!(path.points.iter().all(|p| p.0 == 11. || p.1 == 49.45));
    }
}

#[test]
fn turn_ban_is_honoured_unless_bus_is_exempt() {
    for exempt in [true, false] {
        let mut graph = junction();
        let mut tags = Tags::new();
        tags.insert("type".into(), "restriction".into());
        tags.insert("restriction".into(), "no_left_turn".into());
        if exempt {
            tags.insert("except".into(), "taxi;psv".into());
        }
        graph.restriction(&Relation {
            id: RelationId(8),
            tags,
            refs: vec![
                Ref {
                    role: "from".into(),
                    member: OsmId::Way(WayId(10)),
                },
                Ref {
                    role: "via".into(),
                    member: OsmId::Node(NodeId(2)),
                },
                Ref {
                    role: "to".into(),
                    member: OsmId::Way(WayId(30)),
                },
            ],
        });
        let path = graph.match_route(&[point(0., -100.), point(-100., 0.)]);
        assert_eq!(path.unmatched.is_empty(), exempt);
        assert_eq!(path.signals.len(), usize::from(exempt));
    }
}

#[test]
fn bus_access_and_oneway_override_general_tags() {
    let mut tags = Tags::new();
    tags.insert("highway".into(), "residential".into());
    tags.insert("access".into(), "no".into());
    assert!(!access(&tags, true));
    tags.insert("bus".into(), "yes".into());
    tags.insert("oneway".into(), "yes".into());
    assert!(access(&tags, true));
    assert!(!access(&tags, false));
    tags.insert("oneway:bus".into(), "no".into());
    assert!(access(&tags, false));
}

#[test]
fn longer_weekday_trips_extend_both_ends_of_a_short_service_without_a_vag_branch() {
    use crate::reconstruction::{build, Mode, Observation, Trips, DAY};
    use std::collections::BTreeMap;

    let full: Vec<_> = (0..=14).map(|i| point(100. * i as f64, 0.)).collect();
    let short = &full[8..];
    for (count, two_days, connected, expected) in [
        (10, true, true, true),
        (9, true, true, false),
        (10, false, true, false),
        (10, true, false, false),
    ] {
        let mut graph = Network::default();
        for (i, &p) in full.iter().enumerate() {
            let i = i as i64;
            graph.nodes.insert(i, p);
            if i > 0 && (connected || i != 4) {
                graph.edge(i - 1, i, 1, true, None);
                graph.edge(i, i - 1, 1, false, None);
            }
        }
        let mut archive = BTreeMap::new();
        for dir in ["H", "R"] {
            let mut trips = Trips::new();
            for id in 0..count + 5 {
                let long = id < count;
                let age = if long {
                    1 + u32::from(two_days && id % 2 == 0)
                } else {
                    0
                };
                let mut points = if long { full.clone() } else { short.to_vec() };
                if dir == "R" {
                    points.reverse();
                }
                trips.insert(
                    id,
                    points
                        .into_iter()
                        .enumerate()
                        .map(|(i, p)| Observation {
                            p,
                            time: 900000 - age * DAY + i as u32 * 15,
                            service_day: 20261231 - age,
                            at_stop: i == 0,
                            current_stop: if p == full[0] { 1 } else { 0 },
                            next_stop: if dir == "R" && long { 1 } else { 0 },
                            next_station: 1,
                            ..Default::default()
                        })
                        .collect(),
                );
            }
            archive.insert(dir.into(), trips);
        }
        let result = build(
            Mode::Bus,
            vec![short.to_vec()],
            archive,
            900300,
            Some(&graph),
        );
        let json = serde_json::to_value(&result).unwrap();
        for dir in ["H", "R"] {
            let parts: Vec<_> = json["routes"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|r| r["direction"] == dir)
                .collect();
            assert_eq!(
                parts.len(),
                if expected { 2 } else { 1 },
                "{dir} {count} {two_days} {connected}"
            );
            let main = parts[0]["points"].as_array().unwrap();
            let join = if dir == "H" {
                main.first()
            } else {
                main.last()
            }
            .unwrap();
            assert_eq!(join, &serde_json::json!(short[0].rounded()));
            let clusters = json["directions"][dir]["clusters"].as_array().unwrap();
            assert_eq!(clusters.iter().any(|c| c["reason"] == "variant"), expected);
            if expected {
                let branch = parts[1]["points"].as_array().unwrap();
                assert_eq!(
                    if dir == "H" {
                        branch.last()
                    } else {
                        branch.first()
                    },
                    Some(join)
                );
                assert_eq!(
                    parts[1]["variant_days"],
                    serde_json::json!([20261229, 20261230])
                );
                let summary = result
                    .routes
                    .iter()
                    .map(|r| r.summary())
                    .find(|r| r["direction"] == dir && r["points"] == parts[1]["points"])
                    .unwrap();
                assert_eq!(summary["variant_days"], parts[1]["variant_days"]);
                assert_eq!(summary["curve"], parts[1]["profile"]["curve"]);
                assert!(parts[1]["profile"]["sections"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|s| s["osm"] == true));
            }
        }
    }
}

#[test]
fn weekday_branch_survives_a_sunday_schedule_without_replacing_the_main_road() {
    use crate::reconstruction::{build, Mode, Observation, Trips};
    use std::collections::BTreeMap;

    let main = [-100., 0., 100., 200., 300., 400., 500.].map(|x| point(x, 0.));
    let branch = [main[1], point(0., 250.), point(400., 250.), main[5]];
    let mut graph = Network::default();
    for (i, p) in main.iter().enumerate() {
        graph.nodes.insert(i as i64, *p);
        if i > 0 {
            graph.edge(i as i64 - 1, i as i64, 1, true, Some(30));
        }
    }
    graph.nodes.insert(7, branch[1]);
    graph.nodes.insert(8, branch[2]);
    for (from, to) in [(1, 7), (7, 8), (8, 5)] {
        graph.edge(from, to, 2, true, Some(30));
    }
    for (n, two_days, reverse, expected) in [
        (10, true, false, true),
        (9, true, false, false),
        (12, false, false, false),
        (12, true, true, false),
    ] {
        let mut trips = Trips::new();
        for id in 0..n + 20 {
            let (path, age, service_day) = if id < n {
                let mut path = branch;
                if reverse {
                    path.reverse();
                }
                let earlier = two_days && id % 2 == 0;
                (
                    path.to_vec(),
                    if earlier { 5 } else { 4 },
                    if earlier { 20261228 } else { 20261229 },
                )
            } else {
                (main.to_vec(), 0, 20270102)
            };
            trips.insert(
                id,
                path.into_iter()
                    .enumerate()
                    .map(|(i, p)| Observation {
                        time: 900000 - age * 86400 + i as u32 * 40,
                        p,
                        service_day,
                        ..Default::default()
                    })
                    .collect(),
            );
        }
        let result = build(
            Mode::Bus,
            vec![main.to_vec(), branch.to_vec()],
            BTreeMap::from([("H".into(), trips)]),
            900400,
            Some(&graph),
        );
        let json = serde_json::to_value(result).unwrap();
        let routes = json["routes"].as_array().unwrap();
        assert_eq!(routes.len(), if expected { 2 } else { 1 });
        assert!(routes[0].get("variant_days").is_none());
        let points: Vec<Point> = serde_json::from_value(routes[0]["points"].clone()).unwrap();
        assert!(points
            .iter()
            .all(|p| Path::new(&main).project(*p).distance < 1.));
        if expected {
            assert_eq!(
                routes[1]["variant_days"],
                serde_json::json!([20261228, 20261229])
            );
            assert_eq!(routes[1]["direction"], "H");
            let clusters = json["directions"]["H"]["clusters"].as_array().unwrap();
            assert_eq!(
                clusters
                    .iter()
                    .filter(|c| c["reason"] == "variant" && c["votes"] == 10 && c["recent"] == 0)
                    .count(),
                2
            );
        }
    }
}

// A well sampled but incomplete journey wins the reference selection.
// Additional trips report the bend far outside the original 110 m corridor.
#[test]
fn second_pass_needs_independent_ordered_trips_and_a_connected_road() {
    use crate::reconstruction::{build, Mode, Observation, Trips};
    use std::collections::BTreeMap;

    let straight = [-200., -100., 0., 200., 300., 400.].map(|x| point(x, 0.));
    let bend = point(100., 120.);
    for (count, reverse, connected, stale, expected) in [
        (10, false, true, false, true),
        (9, false, true, false, false),
        (12, true, true, false, false),
        (12, false, false, false, false),
        (12, false, true, true, false),
    ] {
        let mut graph = Network::default();
        for (i, p) in straight.iter().enumerate() {
            graph.nodes.insert(i as i64, *p);
            if i > 0 {
                graph.edge(i as i64 - 1, i as i64, 1, true, Some(30));
            }
        }
        graph.nodes.insert(6, bend);
        graph.edge(2, 6, 2, true, Some(30));
        if connected {
            graph.edge(6, 3, 2, true, Some(30));
        }
        let mut trips = Trips::new();
        for id in 0..count + 30 {
            let mut points = if id < count {
                vec![straight[2], bend, point(108., 120.), straight[3]]
            } else {
                straight.to_vec()
            };
            if reverse && id < count {
                points.reverse();
            }
            let start = if stale && id < count { 100 } else { 100000 };
            trips.insert(
                id,
                points
                    .into_iter()
                    .enumerate()
                    .map(|(i, p)| Observation {
                        p,
                        time: start + i as u32 * 30,
                        ..Default::default()
                    })
                    .collect(),
            );
        }
        let result = build(
            Mode::Bus,
            vec![],
            BTreeMap::from([("R".into(), trips)]),
            100300,
            Some(&graph),
        );
        let json = serde_json::to_value(result).unwrap();
        let data = &json["directions"]["R"];
        let fix = data["clusters"]
            .as_array()
            .unwrap()
            .iter()
            .position(|c| c["reason"] == "recovered");
        assert_eq!(
            fix.is_some(),
            expected,
            "{count} {reverse} {connected} {stale}"
        );
        let points: Vec<Point> =
            serde_json::from_value(json["routes"][0]["points"].clone()).unwrap();
        assert_eq!(Path::new(&points).project(bend).distance < 10., expected);
        if let Some(id) = fix {
            let c = &data["clusters"][id];
            assert_eq!(c["votes"], 10);
            assert_eq!(
                c["affected"],
                serde_json::json!([straight[2].rounded(), straight[3].rounded()])
            );
            assert_eq!(
                data["gps"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter(|v| v[1] == id)
                    .count(),
                10
            );
        }
    }
}

#[test]
fn arrivals_share_station_support_but_never_mix_platform_coordinates() {
    use crate::reconstruction::{build, Mode, Observation, Trips};
    use std::collections::BTreeMap;
    let mut graph = Network::default();
    let road = [0., 100., 200., 300., 400., 500.].map(|x| point(x, 0.));
    for (i, p) in road.iter().enumerate() {
        graph.nodes.insert(i as i64, *p);
        if i > 0 {
            graph.edge(i as i64 - 1, i as i64, 1, true, Some(30));
        }
    }
    for (same_station, n, expected) in [(true, 10, true), (false, 10, false), (true, 9, false)] {
        let mut trips = Trips::new();
        for id in 0..n + 23 {
            let (station, stop, last) = if id < n {
                (1, 6, 5)
            } else if id < n + 8 {
                (if same_station { 1 } else { 2 }, 7, 4)
            } else {
                (3, 8, 3)
            };
            let points = if last == 3 {
                road[..=3].to_vec()
            } else {
                vec![road[1], road[3], road[last]]
            };
            trips.insert(
                id,
                points
                    .into_iter()
                    .enumerate()
                    .map(|(i, p)| Observation {
                        time: 100 + i as u32 * 30,
                        p,
                        next_station: station,
                        next_stop: stop,
                        ..Default::default()
                    })
                    .collect(),
            );
        }
        let result = build(
            Mode::Bus,
            vec![],
            BTreeMap::from([("H".into(), trips)]),
            300,
            Some(&graph),
        );
        let json = serde_json::to_value(result).unwrap();
        let c = json["directions"]["H"]["clusters"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["reason"] == "arrival");
        assert_eq!(c.is_some(), expected);
        if let Some(c) = c {
            assert_eq!(c["votes"], 10);
            assert_eq!(c["center"], serde_json::json!(road[5].rounded()));
        }
    }
}
