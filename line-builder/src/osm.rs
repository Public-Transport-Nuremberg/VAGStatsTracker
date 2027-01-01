//! Local directed bus network. An edge state retains the incoming way so
//! turn restrictions also apply where two consecutive GPS intervals meet.
use crate::geometry::{Path, Point};
use anyhow::{ensure, Result};
use osmpbfreader::{OsmId, OsmPbfReader, Relation, Tags};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::File;

#[cfg(test)]
mod tests;

type Id = i64;
type Cell = (i32, i32);
fn cell(p: Point) -> Cell {
    ((p.0 * 72300. / 60.) as i32, (p.1 * 111200. / 60.) as i32)
}

fn tag<'a>(tags: &'a Tags, key: &str) -> &'a str {
    tags.get(key).map(|s| s.as_str()).unwrap_or("")
}
fn first<'a>(tags: &'a Tags, keys: &[&str]) -> &'a str {
    keys.iter()
        .map(|k| tag(tags, k))
        .find(|s| !s.is_empty())
        .unwrap_or("")
}
fn access(tags: &Tags, forward: bool) -> bool {
    let h = tag(tags, "highway");
    let explicit = first(tags, &["bus", "psv"]);
    let bus = matches!(explicit, "yes" | "designated" | "permissive");
    let road = matches!(
        h,
        "motorway"
            | "motorway_link"
            | "trunk"
            | "trunk_link"
            | "primary"
            | "primary_link"
            | "secondary"
            | "secondary_link"
            | "tertiary"
            | "tertiary_link"
            | "unclassified"
            | "residential"
            | "living_street"
            | "service"
            | "busway"
            | "bus_guideway"
            | "road"
    );
    let special = bus && matches!(h, "pedestrian" | "track" | "cycleway" | "footway" | "path");
    if !road && !special {
        return false;
    }
    if tag(tags, "area") == "yes"
        || matches!(
            first(tags, &["bus", "psv", "motor_vehicle", "vehicle", "access"]),
            "no" | "private" | "agricultural" | "forestry" | "customers"
        )
    {
        return false;
    }
    if !bus
        && matches!(
            tag(tags, "service"),
            "driveway" | "parking_aisle" | "emergency_access"
        )
    {
        return false;
    }
    let directional = if forward {
        ["bus:forward", "psv:forward"]
    } else {
        ["bus:backward", "psv:backward"]
    };
    match first(tags, &directional) {
        "no" => return false,
        "yes" | "designated" => return true,
        _ => {}
    }
    match first(tags, &["oneway:bus", "oneway:psv", "oneway"]) {
        "-1" => !forward,
        "yes" | "true" | "1" => {
            forward || matches!(tag(tags, "busway"), "opposite_lane" | "opposite_track")
        }
        "" if tag(tags, "junction") == "roundabout" || h == "motorway" => forward,
        _ => true,
    }
}

#[derive(Clone, Copy)]
struct Edge {
    from: Id,
    to: Id,
    way: Id,
    length: f64,
    forward: bool,
    limit: Option<u8>,
}
struct Rule {
    to: Id,
    only: bool,
}
#[derive(Default)]
pub struct Network {
    tram: bool,
    nodes: HashMap<Id, Point>,
    signals: HashMap<Id, i8>,
    edges: Vec<Edge>,
    outgoing: HashMap<Id, Vec<usize>>,
    turns: HashMap<(Id, Id), Vec<Rule>>,
    grid: HashMap<Cell, Vec<usize>>,
}

#[derive(Clone, Copy)]
struct Snap {
    edge: usize,
    point: Point,
    offset: f64,
    error: f64,
}

#[derive(Default)]
pub struct Matched {
    pub points: Vec<Point>,
    pub anchors: Vec<usize>,
    pub signals: Vec<(usize, Id)>,
    pub limits: Vec<Option<u8>>,
    pub unmatched: Vec<usize>,
}

// Bound the length of profile sections even on a long, perfectly straight
// OSM edge. Added vertices are interpolation boundaries, not GPS samples.
impl Matched {
    fn append(&mut self, p: Point, limit: Option<u8>, matched: bool) {
        if let Some(&a) = self.points.last() {
            if a == p {
                return;
            }
            if !matched {
                self.unmatched.push(self.points.len() - 1);
            } else {
                let steps = (a.distance(p) / 45.).ceil() as usize;
                for i in 1..steps {
                    let f = i as f64 / steps as f64;
                    self.points
                        .push(Point(a.0 + f * (p.0 - a.0), a.1 + f * (p.1 - a.1)).rounded());
                    self.limits.push(limit);
                }
            }
            self.limits.push(limit);
        }
        self.points.push(p);
    }
}

impl Network {
    pub fn load(file: &std::path::Path) -> Result<(Self, Self)> {
        let mut graph = Self::default();
        let mut tram = Self {
            tram: true,
            ..Self::default()
        };
        let mut tracks = Vec::new();
        let mut track_nodes = HashSet::new();
        let mut reader = OsmPbfReader::new(File::open(file)?);
        let mut ways = Vec::new();
        let mut needed = HashSet::new();
        for way in reader.par_iter_ways() {
            let w = way?;
            if tag(&w.tags, "railway") == "tram"
                && !matches!(tag(&w.tags, "service"), "yard" | "siding")
            {
                track_nodes.extend(w.nodes.iter().map(|n| n.0));
                let dirs = match first(&w.tags, &["oneway:tram", "oneway"]) {
                    "yes" | "true" | "1" => [true, false],
                    "-1" => [false, true],
                    _ => [true, true],
                };
                tracks.push((w.id.0, w.nodes.clone(), dirs));
            }
            let dirs = [access(&w.tags, true), access(&w.tags, false)];
            if !dirs[0] && !dirs[1] {
                continue;
            }
            let limits = ["maxspeed:forward", "maxspeed:backward"].map(|key| {
                first(&w.tags, &["maxspeed:bus", key, "maxspeed"])
                    .parse::<u8>()
                    .ok()
                    .filter(|v| *v > 0)
            });
            needed.extend(w.nodes.iter().map(|n| n.0));
            ways.push((w.id.0, w.nodes, dirs, limits));
        }
        reader.rewind()?;
        for node in reader.par_iter_nodes() {
            let n = node?;
            if track_nodes.contains(&n.id.0) {
                tram.nodes.insert(n.id.0, Point(n.lon(), n.lat()));
            }
            if !needed.contains(&n.id.0) {
                continue;
            }
            graph.nodes.insert(n.id.0, Point(n.lon(), n.lat()));
            if tag(&n.tags, "highway") == "traffic_signals" {
                let direction = match tag(&n.tags, "traffic_signals:direction") {
                    "forward" => 1,
                    "backward" => -1,
                    _ => 0,
                };
                graph.signals.insert(n.id.0, direction);
            }
        }
        drop(needed);
        for (way, nodes, dirs) in tracks {
            for pair in nodes.windows(2) {
                if dirs[0] {
                    tram.edge(pair[0].0, pair[1].0, way, true, None);
                }
                if dirs[1] {
                    tram.edge(pair[1].0, pair[0].0, way, false, None);
                }
            }
        }
        for (way, nodes, dirs, limits) in ways {
            for pair in nodes.windows(2) {
                if dirs[0] {
                    graph.edge(pair[0].0, pair[1].0, way, true, limits[0]);
                }
                if dirs[1] {
                    graph.edge(pair[1].0, pair[0].0, way, false, limits[1]);
                }
            }
        }
        reader.rewind()?;
        for relation in reader.par_iter_relations() {
            graph.restriction(&relation?);
        }
        ensure!(!graph.edges.is_empty(), "No routable roads in OSM file");
        eprintln!(
            "OSM: {} directed edges, {} signals, {} turn rules",
            graph.edges.len(),
            graph.signals.len(),
            graph.turns.len()
        );
        Ok((graph, tram))
    }

    fn edge(&mut self, from: Id, to: Id, way: Id, forward: bool, limit: Option<u8>) {
        let (Some(&a), Some(&b)) = (self.nodes.get(&from), self.nodes.get(&to)) else {
            return;
        };
        let length = a.distance(b);
        if !(0.05..=5000.).contains(&length) {
            return;
        }
        let id = self.edges.len();
        self.edges.push(Edge {
            from,
            to,
            way,
            forward,
            length,
            limit,
        });
        self.outgoing.entry(from).or_default().push(id);
        let (x, y) = cell(a);
        let (u, v) = cell(b);
        for i in x.min(u)..=x.max(u) {
            for j in y.min(v)..=y.max(v) {
                self.grid.entry((i, j)).or_default().push(id);
            }
        }
    }

    fn restriction(&mut self, r: &Relation) {
        if tag(&r.tags, "type") != "restriction"
            || tag(&r.tags, "except")
                .split(';')
                .any(|k| matches!(k.trim(), "bus" | "psv"))
        {
            return;
        }
        let kind = first(
            &r.tags,
            &[
                "restriction:bus",
                "restriction:psv",
                "restriction:motor_vehicle",
                "restriction",
            ],
        );
        if !kind.starts_with("only_") && !kind.starts_with("no_") {
            return;
        }
        let mut via = None;
        let mut from = vec![];
        let mut to = vec![];
        for m in &r.refs {
            match (m.role.as_str(), m.member) {
                ("via", OsmId::Node(id)) => via = Some(id.0),
                ("from", OsmId::Way(id)) => from.push(id.0),
                ("to", OsmId::Way(id)) => to.push(id.0),
                _ => {}
            }
        }
        if let Some(node) = via {
            for a in from {
                for &b in &to {
                    if a == b && kind == "no_u_turn" {
                        continue;
                    }
                    self.turns.entry((node, a)).or_default().push(Rule {
                        to: b,
                        only: kind.starts_with("only_"),
                    });
                }
            }
        }
    }

    fn allowed(&self, a: Edge, b: Edge) -> bool {
        if a.from == b.to {
            return false;
        }
        if self.tram {
            // A shared node at a diamond crossing is not a switch. Tracks
            // can only continue through the node at a shallow angle.
            let chord = self.nodes[&a.from].d2(self.nodes[&b.to]);
            return chord >= a.length * a.length + b.length * b.length + 1.4 * a.length * b.length;
        }
        let Some(rules) = self.turns.get(&(a.to, a.way)) else {
            return true;
        };
        !rules.iter().any(|r| !r.only && r.to == b.way)
            && (!rules.iter().any(|r| r.only) || rules.iter().any(|r| r.only && r.to == b.way))
    }

    fn candidates(&self, p: Point) -> Vec<Snap> {
        self.nearby(p, 8)
    }

    fn nearby(&self, p: Point, count: usize) -> Vec<Snap> {
        let (x, y) = cell(p);
        let mut ids = Vec::new();
        for i in x - 1..=x + 1 {
            for j in y - 1..=y + 1 {
                if let Some(edges) = self.grid.get(&(i, j)) {
                    ids.extend_from_slice(edges);
                }
            }
        }
        ids.sort_unstable();
        ids.dedup();
        let mut snaps = vec![];
        for edge in ids {
            let e = self.edges[edge];
            let endpoints = [self.nodes[&e.from], self.nodes[&e.to]];
            let q = Path::new(&endpoints).project(p);
            if q.distance <= 32. {
                snaps.push(Snap {
                    edge,
                    point: q.point.rounded(),
                    offset: q.along,
                    error: q.distance,
                });
            }
        }
        snaps.sort_by(|a, b| a.error.total_cmp(&b.error));
        snaps.truncate(count);
        if snaps.is_empty() {
            snaps.push(Snap {
                edge: usize::MAX,
                point: p,
                offset: 0.,
                error: 0.,
            });
        }
        snaps
    }

    // One bounded Dijkstra per start candidate. Costs are centimetres from
    // the projected start to the *start* of each reachable directed edge.
    fn paths(&self, start: Snap, max: f64) -> HashMap<usize, (i32, usize)> {
        self.search(start, max, |e| e.length)
    }

    fn search(
        &self,
        start: Snap,
        max: f64,
        mut cost_of: impl FnMut(Edge) -> f64,
    ) -> HashMap<usize, (i32, usize)> {
        let mut dist = HashMap::new();
        if start.edge == usize::MAX {
            return dist;
        }
        let mut queue = BinaryHeap::new();
        queue.push(Reverse((
            -(start.offset * 100.).round() as i32,
            start.edge,
            start.edge,
        )));
        while let Some(Reverse((cost, id, prev))) = queue.pop() {
            if dist.contains_key(&id) {
                continue;
            }
            dist.insert(id, (cost, prev));
            let e = self.edges[id];
            let weight = cost_of(e);
            if !weight.is_finite() {
                continue;
            }
            let next = cost + (weight * 100.).round() as i32;
            if next > (max * 100.) as i32 {
                continue;
            }
            if let Some(edges) = self.outgoing.get(&e.to) {
                for &j in edges {
                    if !dist.contains_key(&j) && self.allowed(e, self.edges[j]) {
                        queue.push(Reverse((next, j, id)));
                    }
                }
            }
        }
        dist
    }

    // Choose both tracks together. One search per departure candidate serves
    // all opposite platforms. The corridor fixes the route, while nearby
    // observations in this direction help choose between parallel tracks.
    pub fn rotation(
        &self,
        ends: [Point; 2],
        corridor: &Path,
        fixes: [&[Point]; 2],
    ) -> Option<[Vec<Point>; 2]> {
        let snaps = ends.map(|p| self.candidates(p));
        let searches: [Vec<_>; 2] = std::array::from_fn(|i| {
            let mut weights = HashMap::new();
            snaps[i]
                .iter()
                .map(|&s| {
                    self.search(s, corridor.length() * 3., |edge| {
                        let factor = weights.entry(edge.to).or_insert_with(|| {
                            let p = self.nodes[&edge.to];
                            let offset = corridor.project(p).distance;
                            if offset > 140. {
                                return f64::INFINITY;
                            }
                            let error = fixes[i]
                                .iter()
                                .map(|&q| p.d2(q))
                                .fold(35. * 35., f64::min)
                                .sqrt();
                            1. + (offset / 30.).powi(2) + error / 35.
                        });
                        edge.length * *factor
                    })
                })
                .collect()
        });
        // Through-running termini may have separate arrival and departure
        // tracks. Prefer a shared edge. Never bridge two platforms by a line.
        let mut best = None;
        let mut score = f64::INFINITY;
        for (i, &a) in snaps[0].iter().enumerate() {
            for (j, &b) in snaps[1].iter().enumerate() {
                let Some((out, _)) = searches[0][i].get(&b.edge) else {
                    continue;
                };
                for (k, &c) in snaps[1].iter().enumerate() {
                    if b.point.distance(c.point) > 12. {
                        continue;
                    }
                    for (l, &d) in snaps[0].iter().enumerate() {
                        if a.point.distance(d.point) > 12. {
                            continue;
                        }
                        let Some((back, _)) = searches[1][k].get(&d.edge) else {
                            continue;
                        };
                        let split = usize::from(i != l) + usize::from(j != k);
                        let cost = (*out + *back) as f64 / 100.
                            + b.offset
                            + d.offset
                            + 50. * (a.error + b.error + c.error + d.error)
                            + 10000. * split as f64;
                        if cost < score {
                            score = cost;
                            best = Some([(i, j), (k, l)]);
                        }
                    }
                }
            }
        }
        let selected = best?;
        Some(std::array::from_fn(|i| {
            let (from, to) = selected[i];
            let start = snaps[i][from];
            let end = snaps[1 - i][to];
            let prev = &searches[i][from];
            let mut edges = Vec::new();
            let mut id = end.edge;
            while id != start.edge {
                id = prev[&id].1;
                edges.push(id);
            }
            let mut route = Matched::default();
            route.append(start.point, None, true);
            for id in edges.into_iter().rev() {
                route.append(self.nodes[&self.edges[id].to].rounded(), None, true);
            }
            route.append(end.point, None, true);
            route.points
        }))
    }

    // Test the directed connection before accepting a gap between clusters.
    pub fn connection(&self, a: Point, b: Point) -> Option<Vec<Point>> {
        let matched = self.match_route(&[a, b]);
        if !matched.unmatched.is_empty() || matched.points.len() < 2 {
            return None;
        }
        let path = Path::new(&matched.points);
        let gap = a.distance(b);
        (gap * 0.7..=gap * 1.5)
            .contains(&path.length())
            .then_some(matched.points)
    }

    // Dynamic programming over directed projections. Keep the whole sequence
    // consistent instead of snapping each GPS centre to the nearest street.
    pub fn match_route(&self, points: &[Point]) -> Matched {
        self.match_sequence(points, false, None)
    }

    pub fn match_tracks(&self, points: &[Point]) -> Matched {
        self.match_sequence(points, true, None)
    }

    // At a turning loop the straight fallback may be cheaper than a legal
    // route. Retry a single short break, keeping all other transitions fixed.
    pub fn close_gap(&self, points: &[Point], old: &Matched, original: &[Path]) -> Option<Matched> {
        let [gap] = old.unmatched[..] else {
            return None;
        };
        let i = old.anchors.iter().position(|&a| a == gap)?;
        if i == 0 || i + 2 >= points.len() || points[i].distance(points[i + 1]) > 160. {
            return None;
        }
        let new = self.match_sequence(points, false, Some(i + 1));
        if !new.unmatched.is_empty() {
            return None;
        }
        let a = old.anchors[i - 1];
        let b = old.anchors[i + 2];
        let end = new.anchors[i + 2];
        if new.anchors[i - 1] != a
            || old.points[..=a] != new.points[..=a]
            || old.points[b..] != new.points[end..]
        {
            return None;
        }
        let changed = Path::new(&new.points[a..=end]);
        let outside = [Path::new(&old.points[..=a]), Path::new(&old.points[b..])];
        if changed.length() > Path::new(&old.points[a..=b]).length() + 220.
            || changed.points.iter().any(|&p| {
                !original.iter().any(|path| path.project(p).distance <= 25.)
                    && !outside.iter().any(|path| path.project(p).distance <= 12.)
            })
        {
            return None;
        }
        Some(new)
    }

    fn match_sequence(&self, points: &[Point], rail: bool, retry: Option<usize>) -> Matched {
        struct State {
            snap: Snap,
            cost: f64,
            previous: usize,
            path: Vec<usize>,
        }
        let mut rows: Vec<Vec<State>> = vec![];
        for (i, &p) in points.iter().enumerate() {
            let limit = if retry == Some(i) || retry == Some(i + 1) {
                32
            } else {
                8
            };
            let mut row: Vec<_> = self
                .nearby(p, limit)
                .into_iter()
                .map(|snap| State {
                    snap,
                    cost: if i == 0 { snap.error } else { f64::INFINITY },
                    previous: 0,
                    path: vec![],
                })
                .collect();
            if i > 0 {
                let gap = p.distance(points[i - 1]);
                // End platforms may be close across a turning loop. Require
                // continuity even when following the loop costs more than
                // the normal penalty for a gap in a bus route.
                let max = if rail {
                    gap * 1.6 + 350.
                } else if retry == Some(i) {
                    (gap * 2.7).max(gap * 1.95 + 35.)
                } else {
                    (gap * 1.95 + 35.).min(2000.)
                };
                for (j, prior) in rows[i - 1].iter().enumerate() {
                    let dist = self.paths(prior.snap, max);
                    for state in &mut row {
                        let s = state.snap;
                        let length = dist.get(&s.edge).map(|(d, _)| *d as f64 / 100. + s.offset);
                        let valid =
                            length.is_some_and(|d| d >= -0.01 && d <= max && d >= gap * 0.25);
                        let penalty = if valid {
                            (length.unwrap() - gap).abs() * 0.32
                        } else if rail || retry.is_some() {
                            10000.
                        } else {
                            85.
                        };
                        let cost = prior.cost + penalty + s.error + s.error * s.error / 16.;
                        if cost >= state.cost {
                            continue;
                        }
                        state.cost = cost;
                        state.previous = j;
                        state.path.clear();
                        if valid {
                            let mut edge = s.edge;
                            state.path.push(edge);
                            while edge != prior.snap.edge {
                                edge = dist[&edge].1;
                                state.path.push(edge);
                            }
                            state.path.reverse();
                        }
                    }
                }
            }
            rows.push(row);
        }
        let mut idx = rows
            .last()
            .unwrap()
            .iter()
            .enumerate()
            .min_by(|(_, a), (_, b)| a.cost.total_cmp(&b.cost))
            .unwrap()
            .0;
        let mut chosen = vec![];
        for row in rows.iter().rev() {
            chosen.push(&row[idx]);
            idx = row[idx].previous;
        }
        chosen.reverse();
        let mut out = Matched::default();
        for state in chosen {
            for &id in state.path.iter().take(state.path.len().saturating_sub(1)) {
                let edge = self.edges[id];
                let p = self.nodes[&edge.to].rounded();
                out.append(p, edge.limit, true);
                if let Some(&direction) = self.signals.get(&edge.to) {
                    if direction == 0 || (direction == 1) == edge.forward {
                        out.signals.push((out.points.len() - 1, edge.to));
                    }
                }
            }
            out.append(
                state.snap.point,
                state.path.last().and_then(|&id| self.edges[id].limit),
                !state.path.is_empty(),
            );
            out.anchors.push(out.points.len() - 1);
        }
        out
    }
}
