//! Timetable variants can be missing on the day of the reference journey.
//! Use a VAG branch or repeated journeys to a known terminal as a proposal.
//! Require independent ordered journeys and a continuous OSM path.
use super::{cluster, consensus, BTreeMap, Direction, Network, Path, Point, Route, Trace, Vote};
use crate::osm::Matched;

const MIN_TRIPS: usize = 10;
const JOIN: f64 = 15.;

fn candidates(chain: &Path, main: &Path) -> Vec<Vec<Point>> {
    let offsets: Vec<_> = chain
        .points
        .iter()
        .map(|&p| main.project(p).distance)
        .collect();
    let mut result = Vec::new();
    let mut i = 0;
    while i < offsets.len() {
        if offsets[i] <= JOIN {
            i += 1;
            continue;
        }
        let start = i.saturating_sub(1);
        while i < offsets.len() && offsets[i] > JOIN {
            i += 1;
        }
        let end = i.min(offsets.len() - 1);
        if (offsets[start] <= JOIN || offsets[end] <= JOIN)
            && (300. ..=2000.).contains(&(chain.at(end) - chain.at(start)))
            && offsets[start..=end].iter().any(|&d| d >= 200.)
        {
            result.push(chain.points[start..=end].to_vec());
        }
    }
    result
}

fn evidence(
    candidate: &Path,
    main: &Path,
    traces: &[Trace],
    data: &Direction,
    platforms: &BTreeMap<u64, Point>,
    extension: bool,
) -> Option<(Vec<Vec<Vote>>, Vec<u32>)> {
    let first = candidate.points[0];
    let last = *candidate.points.last().unwrap();
    let start = main.project(first);
    let end = main.project(last);
    let enters = start.distance <= JOIN;
    let leaves = end.distance <= JOIN;
    if enters && leaves && start.along >= end.along {
        return None;
    }
    let mut bins = BTreeMap::<usize, Vec<Vote>>::new();
    let mut days = BTreeMap::<u32, usize>::new();
    for t in traces {
        if t.service_day == 0 {
            continue;
        }
        // For an open end require this trip's exact terminal platform.
        let at = |id: Option<u64>, p| {
            id.and_then(|id| platforms.get(&id))
                .is_some_and(|q| q.distance(p) < 35.)
        };
        if (!enters && !at(t.departure, first))
            || (!leaves && !at(t.destination.map(|v| v.1), last))
        {
            continue;
        }
        let mut fixes = vec![];
        for (i, &p) in t.points.iter().enumerate() {
            let index = t.start + i;
            let (_, id, day) = data.gps[index];
            if id.is_some() {
                continue;
            }
            let q = candidate.project(p);
            if q.distance <= 30. && main.project(p).distance >= 90. {
                fixes.push((
                    i,
                    q.along,
                    Vote {
                        p,
                        index,
                        day,
                        offset: q.distance,
                    },
                ));
            }
        }
        let (Some(&(a, x, _)), Some(&(b, y, _))) = (fixes.first(), fixes.last()) else {
            continue;
        };
        // A trip may be logged for many minutes while waiting at the
        // outer terminal. Measure travel time after leaving the platform.
        let valid_time = if extension {
            let moving = fixes
                .iter()
                .filter(|(_, s, _)| *s > 75. && *s < candidate.length() - 75.);
            let mut indices = moving.map(|(i, _, _)| *i);
            let Some(first) = indices.next() else {
                continue;
            };
            indices
                .next_back()
                .is_some_and(|last| t.times[last] - t.times[first] <= 900)
                && y - x >= candidate.length() * 0.6
        } else {
            t.times[b] - t.times[a] <= 600
        };
        if fixes.windows(2).any(|w| w[1].1 + 40. < w[0].1)
            || (enters && leaves && y - x < 200.)
            || !valid_time
        {
            continue;
        }
        // Require a neighbouring fix on the common line in travel order.
        let on_main = |i: usize, low: f64, high: f64| {
            let q = main.project(t.points[i]);
            q.distance <= 45. && (low..=high).contains(&q.along)
        };
        if enters
            && !(0..a)
                .rev()
                .take_while(|&i| t.times[a] - t.times[i] <= 240)
                .any(|i| on_main(i, start.along - 700., start.along + 50.))
        {
            continue;
        }
        if leaves
            && !(b + 1..t.points.len())
                .take_while(|&i| t.times[i] - t.times[b] <= 240)
                .any(|i| on_main(i, end.along - 50., end.along + 700.))
        {
            continue;
        }
        *days.entry(t.service_day).or_default() += 1;
        let mut local = BTreeMap::new();
        for (_, along, v) in fixes {
            let bin = (along / 60.).round() as usize;
            let best = local.entry(bin).or_insert(v);
            if v.offset < best.offset {
                *best = v;
            }
        }
        for (bin, v) in local {
            bins.entry(bin).or_default().push(v);
        }
    }
    if days.values().sum::<usize>() < MIN_TRIPS || days.len() < 2 {
        return None;
    }
    Some((
        bins.into_values().filter(|v| v.len() >= 3).collect(),
        days.into_keys().collect(),
    ))
}

// On a one-way loop the return leg may be a separate VAG fragment.
// Only splice short fragments whose endpoints already occur in order.
fn directional_fragments(points: &mut Vec<Point>, original: &[Path]) {
    for part in original {
        if part.length() > 400. {
            continue;
        }
        let Some(a) = points.iter().position(|p| p.distance(part.points[0]) < 2.) else {
            continue;
        };
        let Some(b) = points
            .iter()
            .rposition(|p| p.distance(*part.points.last().unwrap()) < 2.)
        else {
            continue;
        };
        if b > a + 1 && Path::new(&points[a..=b]).length() <= 400. {
            points.splice(a..=b, part.points.iter().copied());
        }
    }
}

fn terminal_loop(
    candidate: &Path,
    road: &Path,
    main: &Path,
    traces: &[Trace],
    data: &Direction,
    platforms: &BTreeMap<u64, Point>,
) -> Option<(Vec<Vec<Vote>>, Vec<u32>)> {
    let terminal = [candidate.points[0], *candidate.points.last()?]
        .into_iter()
        .find(|&p| main.project(p).distance > JOIN)?;
    for &p in road.points {
        let deviation = candidate.project(p).distance;
        if deviation > 65. || (deviation > 35. && p.distance(terminal) > 200.) {
            return None;
        }
    }
    let (bins, days) = evidence(road, main, traces, data, platforms, false)?;
    let supported = bins.iter().any(|votes| {
        let (p, selected, _) = consensus(votes, MIN_TRIPS);
        selected.len() >= MIN_TRIPS
            && p.distance(terminal) < 200.
            && candidate.project(p).distance > road.project(p).distance + 15.
    });
    supported.then_some((bins, days))
}

// A shortened service can end in the middle of several disconnected
// VAG fragments. Group longer journeys by their exact outer platform,
// clipping them at the observed junction with today's main route.
fn longer_trips(
    main: &Path,
    traces: &[Trace],
    platforms: &BTreeMap<u64, Point>,
    before: bool,
) -> BTreeMap<u64, Vec<Trace>> {
    let mut groups = BTreeMap::<u64, Vec<Trace>>::new();
    let join = if before {
        main.points[0]
    } else {
        *main.points.last().unwrap()
    };
    for t in traces.iter().filter(|t| t.service_day != 0) {
        let stop = if before {
            t.departure
        } else {
            t.destination.map(|d| d.1)
        };
        let Some(id) = stop else { continue };
        let Some(&terminal) = platforms.get(&id) else {
            continue;
        };
        let last = t.points.len() - 1;
        if !(500. ..=3000.).contains(&join.distance(terminal))
            || t.points[if before { 0 } else { last }].distance(terminal) > 160.
            || main.project(terminal).distance < 500.
        {
            continue;
        }
        let i = (0..=last)
            .min_by(|&a, &b| t.points[a].d2(join).total_cmp(&t.points[b].d2(join)))
            .unwrap();
        let (a, b) = if before { (0, i) } else { (i, last) };
        if b - a < 4 || t.points[i].distance(join) > 120. {
            continue;
        }
        // On a bend the last fix may precede the actual junction. Require
        // it to be on the adjacent end of the main route, not a nearby road.
        if t.points[i].distance(join) > 45. {
            let q = main.project(t.points[i]);
            let remaining = if before {
                q.along
            } else {
                main.length() - q.along
            };
            if q.distance > 45. || remaining > 120. {
                continue;
            }
        }
        groups.entry(id).or_default().push(Trace {
            start: t.start + a,
            points: t.points[a..=b].to_vec(),
            times: t.times[a..=b].to_vec(),
            departure: t.departure,
            destination: t.destination,
            service_day: t.service_day,
            age: t.age,
        });
    }
    // Keep the tighter set whenever enough trips report at the junction.
    for trips in groups.values_mut() {
        let close = |t: &Trace| {
            let at = if before {
                *t.points.last().unwrap()
            } else {
                t.points[0]
            };
            at.distance(join) <= 45.
        };
        if trips.iter().filter(|t| close(t)).count() >= MIN_TRIPS {
            trips.retain(close);
        }
    }
    groups
}

fn longer_route(
    main: &Path,
    trips: &[Trace],
    data: &Direction,
    graph: &Network,
    terminal: Point,
    before: bool,
) -> Option<Matched> {
    let template = super::reference(trips)?;
    let path = Path::new(&template.points);
    let (start, end) = if before {
        (terminal, main.points[0])
    } else {
        (*main.points.last()?, terminal)
    };
    let mut anchors = vec![start];
    for mut votes in super::vote_bins(trips, &path, data) {
        votes.retain(|v| data.gps[v.index].1.is_none());
        if votes.len() < 3 {
            continue;
        }
        let (p, selected, _) = consensus(&votes, 3);
        if selected.len() >= 3
            && p.distance(*anchors.last()?) > 35.
            && p.distance(end) > 35.
            && main.project(p).distance > 30.
        {
            anchors.push(p);
        }
    }
    anchors.push(end);
    let matched = graph.match_route(&anchors);
    let road = Path::new(&matched.points);
    if !matched.unmatched.is_empty()
        || road.length() > 7500.
        || road.length() > path.length() * 1.35 + 160.
        || (before && matched.points.last()? != &end)
        || (!before && matched.points[0] != start)
    {
        return None;
    }
    Some(matched)
}

// Longer stretches between fixes need independent support from VAG. Keep
// both ends anchored by GPS and allow for separate carriageways at turns.
fn covered(road: &Path, positions: &[f64], original: &[Path]) -> bool {
    if positions.len() < 4
        || positions[0] > 400.
        || road.length() - positions.last().unwrap() > 400.
        || (road.length() > 3500. && road.length() > positions.len() as f64 * 250.)
    {
        return false;
    }
    positions.windows(2).all(|pair| {
        let gap = pair[1] - pair[0];
        gap <= 400.
            || (gap <= 700.
                && road
                    .points
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| (pair[0] + 75. ..=pair[1] - 75.).contains(&road.at(*i)))
                    .all(|(_, &p)| original.iter().any(|path| path.project(p).distance <= 35.)))
    })
}

// Recheck centres on the final directed road before assigning any fixes.
fn record(
    matched: &Matched,
    bins: Vec<Vec<Vote>>,
    original: &[Path],
    data: &mut Direction,
    extension: bool,
) -> bool {
    let road = Path::new(&matched.points);
    let mut positions = vec![];
    let mut accepted = vec![];
    for votes in bins {
        let (p, members, _) = consensus(&votes, 3);
        let q = road.project(p);
        if members.len() >= 3 && q.distance <= 25. {
            positions.push(q.along);
            accepted.push(votes);
        }
    }
    if accepted.len() < 2 || (extension && !covered(&road, &positions, original)) {
        return false;
    }
    for votes in accepted {
        let mut c = cluster(&votes, original, data, 3);
        c.reason = "variant";
        c.matched = matched
            .points
            .iter()
            .copied()
            .min_by(|a, b| a.d2(c.center).total_cmp(&b.d2(c.center)));
        c.affected = Some([matched.points[0], *matched.points.last().unwrap()]);
        data.clusters.push(c);
    }
    true
}

pub(super) fn find(
    main: &Route,
    chains: &[Path],
    original: &[Path],
    traces: &[Trace],
    data: &mut Direction,
    platforms: &BTreeMap<u64, Point>,
    graph: &Network,
) -> Vec<(Matched, Vec<u32>)> {
    let path = Path::new(&main.points);
    let mut parts = vec![];
    for mut points in chains.iter().flat_map(|chain| candidates(chain, &path)) {
        for reverse in [false, true] {
            if reverse {
                points.reverse();
                directional_fragments(&mut points, original);
            }
            let candidate = Path::new(&points);
            let Some((bins, days)) = evidence(&candidate, &path, traces, data, platforms, false)
            else {
                continue;
            };
            let mut anchors = vec![points[0]];
            let end = *points.last().unwrap();
            for &p in &points[1..points.len() - 1] {
                if p.distance(*anchors.last().unwrap()) > 55. && p.distance(end) > 35. {
                    anchors.push(p);
                }
            }
            anchors.push(end);
            let matched = graph.match_route(&anchors);
            let road = Path::new(&matched.points);
            let detached = |p: Point, q: Point| {
                path.project(p).distance <= JOIN && path.project(q).distance > JOIN
            };
            if !matched.unmatched.is_empty()
                || detached(points[0], matched.points[0])
                || detached(end, *matched.points.last().unwrap())
                || road.length() < candidate.length() * 0.8
                || road.length() > candidate.length() * 1.25
                || points.iter().any(|&p| road.project(p).distance > 35.)
            {
                continue;
            }
            // VAG may supply only the arrival path through a one-way loop.
            // A different departure street needs its own ordered GPS support.
            let (bins, days) = if matched
                .points
                .iter()
                .any(|&p| candidate.project(p).distance > 35.)
            {
                let Some(evidence) =
                    terminal_loop(&candidate, &road, &path, traces, data, platforms)
                else {
                    continue;
                };
                evidence
            } else {
                (bins, days)
            };
            if record(&matched, bins, original, data, false) {
                parts.push((matched, days));
                break;
            }
        }
    }
    for before in [true, false] {
        for (id, trips) in longer_trips(&path, traces, platforms, before) {
            let terminal = platforms[&id];
            if trips.len() < MIN_TRIPS
                || parts
                    .iter()
                    .any(|(m, _)| Path::new(&m.points).project(terminal).distance < 100.)
            {
                continue;
            }
            let Some(matched) = longer_route(&path, &trips, data, graph, terminal, before) else {
                continue;
            };
            let road = Path::new(&matched.points);
            let Some((bins, days)) = evidence(&road, &path, &trips, data, platforms, true) else {
                continue;
            };
            if record(&matched, bins, original, data, true) {
                parts.push((matched, days));
            }
        }
    }
    parts
}

#[test]
fn long_extensions_need_dense_fixes_and_a_corridor_across_sparse_intervals() {
    let point = |x: f64, y: f64| Point(11. + x / 72300., 49.45 + y / 111200.);
    let points: Vec<_> = (0..=120).map(|i| point(i as f64 * 40., 0.)).collect();
    let road = Path::new(&points);
    let positions: Vec<_> = (0..=24)
        .filter(|i| *i != 8 && *i != 9)
        .map(|i| i as f64 * 200.)
        .collect();
    // The 600 m gap is only safe on the supplied road.
    let same = [point(1400., 10.), point(2000., 10.)];
    let other = [point(1400., 10.), point(1700., 80.), point(2000., 10.)];
    assert!(covered(&road, &positions, &[Path::new(&same)]));
    assert!(!covered(&road, &positions, &[]));
    assert!(!covered(&road, &positions, &[Path::new(&other)]));
    assert!(!covered(&road, &positions[3..], &[Path::new(&points)]));
    let sparse: Vec<_> = (0..=16).map(|i| i as f64 * 300.).collect();
    assert!(!covered(&road, &sparse, &[Path::new(&points)]));
}

#[test]
fn missed_junction_must_still_be_on_the_common_approach() {
    let point = |x: f64, y: f64| Point(11. + x / 72300., 49.45 + y / 111200.);
    let common = [point(-400., 0.), point(0., 0.)];
    let terminal = point(800., 0.);
    let platforms = BTreeMap::from([(1, terminal)]);
    for (x, y, expected) in [(-90., 5., true), (-90., 60., false), (-130., 0., false)] {
        let trip = Trace {
            points: vec![
                point(x, y),
                point(180., 0.),
                point(400., 0.),
                point(600., 0.),
                terminal,
            ],
            times: vec![0, 30, 60, 90, 120],
            service_day: 20261228,
            destination: Some((1, 1)),
            start: 0,
            age: 2,
            departure: None,
        };
        let groups = longer_trips(&Path::new(&common), &[trip], &platforms, false);
        assert_eq!(groups.contains_key(&1), expected);
    }
}

#[test]
fn one_way_departure_requires_independent_fixes_near_the_terminal() {
    use super::{traces, Observation, Trips};
    let point = |x: f64, y: f64| Point(11. + x / 72300., 49.45 + y / 111200.);
    let common = [point(400., 0.), point(600., 0.)];
    let terminal = point(0., 0.);
    let arrival = [terminal, common[0]];
    let platforms = BTreeMap::from([(1, terminal)]);
    for (count, x, offset, expected) in [
        (10, 80., 47., true),
        (9, 80., 47., false),
        (10, 230., 47., false),
        (10, 80., 70., false),
    ] {
        let departure = [terminal, point(x, offset), point(300., 0.), common[0]];
        let mut trips = Trips::new();
        for id in 0..10 {
            let mut observed = [terminal, point(50., 0.), departure[2], common[1]];
            if id < count {
                observed[1] = departure[1];
            }
            trips.insert(
                id,
                observed
                    .into_iter()
                    .enumerate()
                    .map(|(i, p)| Observation {
                        time: 100 + i as u32 * 30,
                        service_day: 20261228 + (id % 2) as u32,
                        current_stop: 1,
                        at_stop: i == 0,
                        p,
                        ..Default::default()
                    })
                    .collect(),
            );
        }
        let mut data = Direction::default();
        let journeys = traces(&mut trips, 300, &mut data);
        let proof = terminal_loop(
            &Path::new(&arrival),
            &Path::new(&departure),
            &Path::new(&common),
            &journeys,
            &data,
            &platforms,
        );
        assert_eq!(
            proof.is_some(),
            expected,
            "votes={count} x={x} offset={offset}"
        );
    }
}
