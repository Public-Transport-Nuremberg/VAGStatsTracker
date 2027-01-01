use crate::geometry::{Path, Point, Projection};
use crate::{osm::Network, profile::Profile};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap, HashSet};

mod comparison;
mod recovery;
mod terminal;
#[cfg(test)]
mod tests;
mod tram;
mod variants;

const BIN: f64 = 35.;
const RADIUS: f64 = 30.;
const MAX_GAP: f64 = 250.;
const TRAM_OFFSET: f64 = 120.;
pub const DAY: u32 = 86_400;
// Relative weights of rolling 24-hour windows, newest first.
pub const DAY_WEIGHTS: [usize; 7] = [64, 32, 16, 8, 4, 2, 1];

#[derive(Clone, Copy, PartialEq, Debug, Serialize)]
pub enum Mode {
    Bus,
    Tram,
    UBahn,
}

impl Mode {
    pub fn for_line(line: &str) -> Self {
        match line {
            "U1" | "U2" | "U3" => Self::UBahn,
            "4" | "5" | "6" | "7" | "8" | "10" | "11" => Self::Tram,
            _ => Self::Bus,
        }
    }
}

#[derive(Clone, Default)]
pub struct Observation {
    pub p: Point,
    pub time: u32,
    pub at_stop: bool,
    pub current_stop: u64,
    pub next_stop: u64,
    pub next_station: u64,
    pub service_day: u32,
    pub previous: u32,
}
pub type Trips = BTreeMap<u64, Vec<Observation>>;

#[derive(Serialize)]
pub struct Analysis {
    comparison: BTreeMap<String, comparison::Comparison>,
    day_weights: [usize; 7],
    original: Vec<Vec<Point>>,
    pub routes: Vec<Route>,
    pub directions: BTreeMap<String, Direction>,
}

#[derive(Serialize)]
pub struct Route {
    direction: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    variant_days: Vec<u32>,
    points: Vec<Point>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile: Option<Profile>,
}

impl Route {
    pub fn summary(&self) -> serde_json::Value {
        serde_json::json!({"direction":self.direction, "points":self.points,
            "variant_days":self.variant_days,
            "curve":self.profile.as_ref().map(|p|&p.curve)})
    }
}

#[derive(Default, Serialize)]
pub struct Direction {
    trips: usize,
    // Coordinate, cluster index (if selected), age in full 24-hour periods.
    gps: Vec<(Point, Option<usize>, usize)>,
    clusters: Vec<Cluster>,
}

#[derive(Serialize)]
struct Cluster {
    center: Point,
    #[serde(skip_serializing_if = "Option::is_none")]
    corridor: Option<(usize, usize)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    affected: Option<[Point; 2]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    matched: Option<Point>,
    vag: Option<Point>,
    deviation: Option<u32>,
    votes: usize,
    recent: usize,
    spread: u32,
    reason: &'static str,
    #[serde(skip)]
    projection: Option<Projection>,
}

struct Trace {
    points: Vec<Point>,
    departure: Option<u64>,
    service_day: u32,
    times: Vec<u32>,
    destination: Option<(u64, u64)>,
    age: usize,
    start: usize,
}

impl Trace {
    fn recent(&self) -> bool {
        self.age == 0
    }
}

fn traces(trips: &mut Trips, as_of: u32, result: &mut Direction) -> Vec<Trace> {
    let mut traces = Vec::new();
    for trip in trips.values_mut() {
        trip.sort_unstable_by(|a, b| {
            a.time
                .cmp(&b.time)
                .then(a.p.0.total_cmp(&b.p.0))
                .then(a.p.1.total_cmp(&b.p.1))
        });
        let mut points = Vec::new();
        let mut departure = None;
        let mut times = Vec::new();
        let mut destination = None;
        let start = result.gps.len();
        let mut last_time = 0;
        let service_day = trip.first().map_or(0, |o| o.service_day);
        for o in trip {
            let Some(age) = as_of.checked_sub(o.time) else {
                continue;
            };
            let day = (age / DAY) as usize;
            if day >= DAY_WEIGHTS.len() {
                continue;
            }
            // A repeated position can still change the reported stop.
            // Never use a rejected jump to infer the arrival platform.
            destination = (!o.at_stop && o.next_stop != 0 && o.next_station != 0)
                .then_some((o.next_station, o.next_stop));
            if let Some(&last) = points.last() {
                let d = o.p.distance(last);
                // Discard dwell repeats, conflicting timestamps and implausible jumps.
                if d < 6. {
                    continue;
                }
                if o.time <= last_time || d > 40. + 33. * (o.time - last_time) as f64 {
                    destination = None;
                    continue;
                }
            }
            if points.is_empty() && o.at_stop && o.current_stop != 0 {
                departure = Some(o.current_stop);
            }
            points.push(o.p);
            times.push(o.time);
            result.gps.push((o.p.rounded(), None, day));
            last_time = o.time;
        }
        if points.len() >= 3 {
            traces.push(Trace {
                points,
                departure,
                service_day,
                times,
                destination,
                age: ((as_of - last_time) / DAY) as usize,
                start,
            });
        }
    }
    result.trips = traces.len();
    traces
}

// Pick a long, well sampled real journey for ordering only. Reward cells
// visited by other journeys, so an isolated excursion can't win on length.
fn reference(traces: &[Trace]) -> Option<&Trace> {
    let recent = traces.iter().filter(|t| t.recent()).count() >= 3;
    let candidates: Vec<_> = traces.iter().filter(|t| !recent || t.recent()).collect();
    let cell = |p: &Point| ((p.0 * 900.) as i32, (p.1 * 1390.) as i32);
    let mut counts = HashMap::new();
    for t in &candidates {
        for c in t.points.iter().map(cell).collect::<HashSet<_>>() {
            let (trips, weight) = counts.entry(c).or_insert((0usize, 0usize));
            *trips += 1;
            *weight += DAY_WEIGHTS[t.age];
        }
    }
    candidates.into_iter().max_by_key(|t| {
        let cells = t
            .points
            .iter()
            .map(cell)
            .filter(|c| counts[c].0 >= 3)
            .collect::<HashSet<_>>();
        let covered = cells.len();
        let support: usize = cells.iter().map(|c| counts[c].1).sum();
        let gaps = t
            .points
            .windows(2)
            .filter(|p| p[0].distance(p[1]) > 650.)
            .count();
        let quality = (covered * 5 + t.points.len().min(covered * 2)).saturating_sub(gaps * 3);
        (quality * support / covered.max(1), DAY_WEIGHTS[t.age])
    })
}

#[derive(Clone, Copy)]
struct Vote {
    p: Point,
    day: usize,
    index: usize,
    offset: f64,
}

fn consensus(votes: &[Vote], minimum: usize) -> (Point, Vec<&Vote>, u32) {
    // Limit the influence of parked vehicles to one vote per trip and bin.
    // Count neighbours on a small grid to avoid a quadratic search at stops.
    let mut cells = BTreeMap::new();
    for v in votes {
        let key = (
            (v.p.0 * 7230.).round() as i32,
            (v.p.1 * 11120.).round() as i32,
        );
        cells.entry(key).or_insert(v.p);
    }
    let inside = |v: &Vote, p: Point| v.p.d2(p) <= RADIUS * RADIUS;
    let seed = cells
        .into_values()
        .max_by_key(|p| {
            let mut weight = 0;
            let mut total = 0;
            for v in votes.iter().filter(|v| inside(v, *p)) {
                total += 1;
                weight += DAY_WEIGHTS[v.day];
            }
            // A single fresh observation cannot displace a confirmed cluster.
            (total >= minimum, weight, total)
        })
        .unwrap();
    let selected: Vec<_> = votes.iter().filter(|v| inside(v, seed)).collect();
    let weight = |v: &Vote| DAY_WEIGHTS[v.day] as f64;
    let total = selected.iter().map(|v| weight(v)).sum::<f64>();
    let center = Point(
        selected.iter().map(|v| v.p.0 * weight(v)).sum::<f64>() / total,
        selected.iter().map(|v| v.p.1 * weight(v)).sum::<f64>() / total,
    )
    .rounded();
    let spread = (selected
        .iter()
        .map(|v| v.p.d2(center) * weight(v))
        .sum::<f64>()
        / total)
        .sqrt()
        .round() as u32;
    (center, selected, spread)
}

fn cluster(votes: &[Vote], original: &[Path], result: &mut Direction, minimum: usize) -> Cluster {
    let (center, selected, spread) = consensus(votes, minimum);
    let recent = selected.iter().filter(|v| v.day == 0).count();
    for v in &selected {
        result.gps[v.index].1 = Some(result.clusters.len());
    }
    let projection = original
        .iter()
        .map(|path| path.project(center))
        .min_by(|a, b| a.distance.total_cmp(&b.distance));
    Cluster {
        center,
        corridor: None,
        affected: None,
        matched: None,
        vag: projection.map(|p| p.point.rounded()),
        deviation: projection.map(|p| p.distance.round() as u32),
        votes: selected.len(),
        recent,
        spread,
        projection,
        reason: "support",
    }
}

fn reconstruct(
    traces: &[Trace],
    original: &[Path],
    result: &mut Direction,
    minimum: usize,
    template: &Trace,
    extension: &[Point],
) -> f64 {
    let mut points = template.points.clone();
    if !extension.is_empty() {
        points.pop();
        points.extend_from_slice(extension);
    }
    let path = Path::new(&points);
    for votes in vote_bins(traces, &path, result)
        .iter()
        .filter(|v| !v.is_empty())
    {
        let c = cluster(votes, original, result, minimum);
        result.clusters.push(c);
    }
    path.length()
}

fn vote_bins(traces: &[Trace], path: &Path, result: &Direction) -> Vec<Vec<Vote>> {
    // Older points from the abandoned street can project into empty bins
    // around a turn. Only let history fill holes close to today's trace.
    let recent_template = traces.iter().filter(|t| t.recent()).count() >= 3;
    let mut bins = vec![Vec::new(); (path.length() / BIN).round() as usize + 1];
    for trace in traces {
        let mut choices = BTreeMap::<usize, Vote>::new();
        for (i, &p) in trace.points.iter().enumerate() {
            let q = path.project(p);
            let day = result.gps[trace.start + i].2;
            if q.distance > 110. || (recent_template && day > 0 && q.distance > BIN) {
                continue;
            }
            let bin = (q.along / BIN).round() as usize;
            let offset = (q.along - bin as f64 * BIN).abs() + q.distance * 0.2;
            let vote = Vote {
                p,
                index: trace.start + i,
                day,
                offset,
            };
            let best = choices.entry(bin).or_insert(vote);
            if offset < best.offset {
                *best = vote;
            }
        }
        for (bin, vote) in choices {
            bins[bin].push(vote);
        }
    }
    bins
}

// The bus GeoJSON consists of many sequential fragments. Never connect
// disconnected branches simply because they are adjacent in the file.
fn join_fragments(original: &[Vec<Point>]) -> Vec<Vec<Point>> {
    let mut chains: Vec<Vec<Point>> = vec![];
    for part in original {
        if let Some(chain) = chains.last_mut() {
            if chain.last().unwrap().distance(part[0]) < 12. {
                chain.extend_from_slice(part);
                continue;
            }
        }
        chains.push(part.clone());
    }
    chains
}

fn bus_routes(
    direction: &str,
    clusters: &mut [Cluster],
    original: &[Path],
    reference_length: f64,
    network: Option<&Network>,
    traces: &[Trace],
) -> Vec<Route> {
    let mut runs: Vec<(Vec<usize>, Vec<Point>)> = vec![];
    let mut witnesses = vec![];
    for (i, c) in clusters.iter().enumerate() {
        if c.votes < 3 {
            continue;
        }
        if let Some((indices, points)) = runs.last_mut() {
            let previous = *points.last().unwrap();
            let gap = previous.distance(c.center);
            let from = *indices.last().unwrap();
            let between = &clusters[from + 1..i];
            let bridge = if (120. ..=1500.).contains(&gap) {
                original
                    .iter()
                    .find_map(|p| p.bridge(previous, c.center, true))
            } else {
                None
            };
            let road = (120. ..=1500.).contains(&gap)
                && network
                    .and_then(|graph| graph.connection(previous, c.center))
                    .is_some_and(|points| {
                        let path = Path::new(&points);
                        if gap <= MAX_GAP
                            || bridge.as_ref().is_some_and(|vag| {
                                vag.iter().all(|&p| path.project(p).distance <= 45.)
                            })
                        {
                            return true;
                        }
                        if let Some(ids) = intermediate_fixes(&path, between) {
                            witnesses.extend(ids.into_iter().map(|j| (from + 1 + j, from, i)));
                            return true;
                        }
                        gap <= 650. && through_trips(traces, previous, c.center)
                    });
            // At a loop the closest lane can lead away from the next stop.
            // Re-evaluate the gap with the following anchor before splitting.
            let road = road
                || (gap > MAX_GAP
                    && gap <= 650.
                    && bridge.is_none()
                    && between.len() >= 2
                    && network.is_some_and(|graph| {
                        let Some(next) = clusters[i + 1..].iter().find(|c| c.votes >= 3) else {
                            return false;
                        };
                        let Some(ids) = confirmed_turn(
                            graph,
                            original,
                            [previous, c.center, next.center],
                            between,
                        ) else {
                            return false;
                        };
                        witnesses.extend(ids.into_iter().map(|j| (from + 1 + j, from, i)));
                        true
                    }));
            // A reversed VAG shape may confirm the corridor above, but
            // forcing its vertices onto a divided road can create a U-turn.
            let bridge = if road {
                None
            } else if bridge.is_some() && network.is_some() {
                original
                    .iter()
                    .find_map(|p| p.bridge(previous, c.center, false))
            } else {
                bridge
            };
            if gap <= MAX_GAP
                || road
                || bridge.is_some()
                || (network.is_none() && original.is_empty() && gap <= 450.)
            {
                indices.push(i);
                points.extend(bridge.unwrap_or_default());
                points.push(c.center);
                continue;
            }
        }
        runs.push((vec![i], vec![c.center]));
    }
    let coverage: f64 = runs
        .iter()
        .filter(|(ids, _)| ids.len() >= 3)
        .map(|(_, points)| Path::new(points).length())
        .sum();
    let sparse = !original.is_empty() && coverage < reference_length * 0.6;
    let mut routes = vec![];
    for (indices, points) in runs {
        let reason = if sparse {
            "sparse"
        } else if indices.len() < 3 {
            "isolated"
        } else {
            "bus"
        };
        for i in indices {
            clusters[i].reason = reason;
        }
        if reason == "bus" {
            routes.push(Route {
                direction: Some(direction.to_owned()),
                variant_days: vec![],
                points,
                profile: None,
            });
        }
    }
    for (i, from, to) in witnesses {
        if clusters[to].reason == "bus" {
            clusters[i].reason = "corridor";
            clusters[i].corridor = Some((from, to));
        }
    }
    routes
}

fn confirmed_turn(
    graph: &Network,
    original: &[Path],
    anchors: [Point; 3],
    between: &[Cluster],
) -> Option<Vec<usize>> {
    if anchors[1].distance(anchors[2]) > MAX_GAP {
        return None;
    }
    let matched = graph.match_route(&anchors);
    if !matched.unmatched.is_empty() {
        return None;
    }
    let path = Path::new(&matched.points[..=matched.anchors[1]]);
    let gap = anchors[0].distance(anchors[1]);
    if !(gap * 0.7..=gap * 1.5).contains(&path.length())
        || !original.iter().any(|chain| {
            path.points
                .iter()
                .all(|&p| chain.project(p).distance <= 25.)
        })
    {
        return None;
    }
    intermediate_fixes(&path, between).filter(|ids| ids.len() >= 2)
}

// Sparse observations can corroborate an existing road, but never become
// independent geometry anchors. Allow 25 m for projection error.
fn intermediate_fixes(path: &Path, between: &[Cluster]) -> Option<Vec<usize>> {
    let mut last = 0.;
    let mut ids = Vec::new();
    for (i, cluster) in between.iter().enumerate() {
        let q = path.project(cluster.center);
        if q.distance <= 25. && q.along > last {
            if q.along - last > MAX_GAP + 25. {
                return None;
            }
            last = q.along;
            ids.push(i);
        }
    }
    (last > 0. && path.length() - last <= MAX_GAP + 25.).then_some(ids)
}

// A road can have no interior samples when many buses report at the same
// two locations. Require three separate trips traversing them in order.
fn through_trips(traces: &[Trace], a: Point, b: Point) -> bool {
    traces
        .iter()
        .filter(|t| {
            t.points
                .windows(2)
                .any(|p| p[0].d2(a) <= 50. * 50. && p[1].d2(b) <= 50. * 50.)
        })
        .take(3)
        .count()
        == 3
}

// Replace only a bounded excursion, preserving every VAG vertex outside it.
// A second direction may corroborate the same excursion, never splice twice.
struct Splice {
    start: Projection,
    end: Projection,
    direction: String,
    indices: Vec<usize>,
}

fn tram_routes(
    original: &[Point],
    directions: &mut BTreeMap<String, Direction>,
    tracks: Option<&Network>,
) -> Vec<Point> {
    let mut patches = Vec::<Splice>::new();
    for (direction, data) in directions.iter_mut() {
        let mut anchor = None;
        let mut run: Vec<usize> = Vec::new();
        for (i, c) in data.clusters.iter_mut().enumerate() {
            let p = c.projection.unwrap();
            if c.votes < 8 {
                continue;
            }
            c.reason = if p.distance >= TRAM_OFFSET {
                "unconfirmed"
            } else {
                "tram"
            };
            if p.distance > 40. {
                if anchor.is_some() {
                    run.push(i);
                }
                continue;
            }
            if let Some(start) = anchor {
                patches.push(Splice {
                    start,
                    end: p,
                    direction: direction.clone(),
                    indices: std::mem::take(&mut run),
                });
            }
            anchor = Some(p);
        }
    }
    patches.retain_mut(|patch| {
        let clusters = &directions[&patch.direction].clusters;
        let mut far = 0;
        let mut confirmed = false;
        let mut last = patch.start.point;
        let mut length = 0.;
        for &i in &patch.indices {
            let c = &clusters[i];
            far = if c.projection.unwrap().distance >= TRAM_OFFSET {
                far + 1
            } else {
                0
            };
            confirmed |= far >= 3;
            let step = last.distance(c.center);
            if step > MAX_GAP {
                return false;
            }
            length += step;
            last = c.center;
        }
        if !confirmed || last.distance(patch.end.point) > MAX_GAP {
            return false;
        }
        if patch.start.along > patch.end.along {
            std::mem::swap(&mut patch.start, &mut patch.end);
            patch.indices.reverse();
        }
        let replaced = patch.end.along - patch.start.along;
        (60. ..=length * 2.).contains(&replaced) && length <= replaced * 5.
    });
    patches.sort_by(|a, b| a.start.along.total_cmp(&b.start.along));
    let (prefix, suffix) = tram::extensions(directions, tracks);
    let (mut output, mut cursor) = match prefix {
        Some((anchor, mut points)) => {
            points.reverse();
            (points, anchor.segment + 1)
        }
        None => (Vec::new(), 0),
    };
    let stop = suffix
        .as_ref()
        .map_or(original.len(), |(anchor, _)| anchor.segment + 1);
    for patch in patches {
        if patch.start.segment < cursor || patch.end.segment >= stop {
            continue;
        }
        output.extend_from_slice(&original[cursor..=patch.start.segment]);
        output.push(patch.start.point);
        let clusters = &mut directions.get_mut(&patch.direction).unwrap().clusters;
        for i in patch.indices {
            clusters[i].reason = "detour";
            output.push(clusters[i].center);
        }
        output.push(patch.end.point);
        cursor = patch.end.segment + 1;
    }
    output.extend_from_slice(&original[cursor..stop]);
    if let Some((_, points)) = suffix {
        output.extend(points);
    }
    output
}

pub fn build(
    mode: Mode,
    original: Vec<Vec<Point>>,
    archive: BTreeMap<String, Trips>,
    as_of: u32,
    network: Option<&Network>,
) -> Analysis {
    let chains = join_fragments(&original);
    let bridges: Vec<_> = chains.iter().map(|part| Path::new(part)).collect();
    let paths: Vec<_> = original.iter().map(|part| Path::new(part)).collect();
    let mut routes = vec![];
    let mut directions = BTreeMap::new();
    let platforms = if mode == Mode::Bus && network.is_some() {
        terminal::platforms(&archive, as_of)
    } else {
        BTreeMap::new()
    };
    for (dir, mut trips) in archive {
        let mut data = Direction::default();
        let traces = traces(&mut trips, as_of, &mut data);
        if let Some(template) = reference(&traces).filter(|_| mode != Mode::UBahn) {
            let minimum = if mode == Mode::Tram { 8 } else { 3 };
            let extension = if mode == Mode::Bus {
                network.and_then(|graph| {
                    terminal::approach(&trips, template, &platforms, graph, as_of)
                })
            } else {
                None
            };
            let length = reconstruct(
                &traces,
                &paths,
                &mut data,
                minimum,
                template,
                extension.as_deref().unwrap_or_default(),
            );
            if mode == Mode::Bus {
                let mut parts =
                    bus_routes(&dir, &mut data.clusters, &bridges, length, network, &traces);
                if let Some(graph) = network {
                    if let (Some(part), Some(target)) =
                        (parts.last_mut(), extension.as_ref().and_then(|e| e.last()))
                    {
                        terminal::finish(&mut part.points, *target, graph);
                    }
                    let last = parts.len().checked_sub(1);
                    for (i, part) in parts.iter_mut().enumerate() {
                        let matched = recovery::repair(
                            graph,
                            &mut part.points,
                            &traces,
                            &mut data,
                            &paths,
                            Some(i) == last && extension.is_none(),
                        );
                        if matched.points.len() < 2 {
                            continue;
                        }
                        let matched = graph
                            .close_gap(&part.points, &matched, &bridges)
                            .filter(|new| {
                                recovery::better_fit(
                                    &Path::new(&matched.points),
                                    &Path::new(&new.points),
                                    &data,
                                )
                            })
                            .unwrap_or(matched);
                        for c in data
                            .clusters
                            .iter_mut()
                            .filter(|c| matches!(c.reason, "bus" | "recovered" | "arrival"))
                        {
                            if let Some(i) = part.points.iter().position(|&p| p == c.center) {
                                c.matched = Some(matched.points[matched.anchors[i]]);
                            }
                        }
                        part.profile = Some(Profile::measure(&matched, &trips, as_of));
                        part.points = matched.points;
                    }
                }
                if let (Some(graph), [main]) = (network, parts.as_slice()) {
                    if main.points.len() >= 2 {
                        let alternatives = variants::find(
                            main, &bridges, &paths, &traces, &mut data, &platforms, graph,
                        );
                        for (matched, days) in alternatives {
                            parts.push(Route {
                                direction: Some(dir.clone()),
                                variant_days: days,
                                profile: Some(Profile::measure(&matched, &trips, as_of)),
                                points: matched.points,
                            });
                        }
                    }
                }
                routes.extend(parts);
            }
        }
        directions.insert(dir, data);
    }
    if mode == Mode::Tram && original.len() == 1 {
        let corridor = tram_routes(&original[0], &mut directions, network);
        if let Some(pair) = network.and_then(|g| tram::directed(&corridor, &mut directions, g)) {
            routes.extend(pair);
        } else {
            routes.push(Route {
                direction: None,
                variant_days: vec![],
                points: corridor,
                profile: None,
            });
        }
    }
    let missing_bus_direction = mode == Mode::Bus
        && directions
            .keys()
            .any(|dir| !routes.iter().any(|r| r.direction.as_ref() == Some(dir)));
    if routes.is_empty() || missing_bus_direction {
        routes.extend(original.iter().cloned().map(|points| Route {
            direction: None,
            variant_days: vec![],
            points,
            profile: None,
        }));
    }
    Analysis {
        comparison: comparison::measure(&paths, &routes, &directions),
        day_weights: DAY_WEIGHTS,
        original,
        routes,
        directions,
    }
}
