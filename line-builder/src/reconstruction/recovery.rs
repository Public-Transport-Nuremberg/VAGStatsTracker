//! A sparse reference trip can cut across a bend or end before a terminus.
//! Reconsider unused fixes only inside one gap, with the original match as
//! the default. Keep the same OSM constraints, even at the join vertices.
use super::{
    cluster, consensus, BTreeMap, Direction, Network, Path, Point, Trace, Vote, DAY_WEIGHTS,
};
use crate::osm::Matched;

const MIN_TRIPS: usize = 10;

fn unused(data: &Direction, t: &Trace, i: usize) -> Option<Vote> {
    let index = t.start + i;
    let (p, id, day) = data.gps[index];
    id.is_none().then_some(Vote {
        p,
        index,
        day,
        offset: 0.,
    })
}

// A confirmed bend needs observations in travel order on both sides.
// Give each journey at most one vote per gap, even if it waited at lights.
fn bends(road: &Matched, traces: &[Trace], data: &Direction) -> BTreeMap<usize, Vec<Vote>> {
    let path = Path::new(&road.points);
    let mut groups = BTreeMap::<usize, Vec<Vote>>::new();
    for t in traces {
        let q: Vec<_> = t.points.iter().map(|&p| path.project(p)).collect();
        let mut choices = BTreeMap::new();
        for i in 1..q.len() - 1 {
            let Some(mut vote) = unused(data, t, i) else {
                continue;
            };
            let pos = q[i];
            if !(18. ..=200.).contains(&pos.distance) {
                continue;
            }
            let j = road.anchors.partition_point(|&v| v <= pos.segment);
            if j == 0 || j == road.anchors.len() {
                continue;
            }
            let (a, b) = (path.at(road.anchors[j - 1]), path.at(road.anchors[j]));
            if !(120. ..=800.).contains(&(b - a)) || pos.along < a + 10. || pos.along > b - 10. {
                continue;
            }
            let before = (0..i)
                .rev()
                .take_while(|&k| t.times[i] - t.times[k] <= 180)
                .any(|k| {
                    q[k].distance <= 35.
                        && (a - 500. ..=a + 25.).contains(&q[k].along)
                        && q[k].along + 15. < pos.along
                });
            let after = (i + 1..q.len())
                .take_while(|&k| t.times[k] - t.times[i] <= 180)
                .any(|k| {
                    q[k].distance <= 35.
                        && (b - 25. ..=b + 500.).contains(&q[k].along)
                        && q[k].along > pos.along + 15.
                });
            if before && after {
                vote.offset = pos.distance;
                let best = choices.entry(j).or_insert(vote);
                if vote.offset > best.offset {
                    *best = vote;
                }
            }
        }
        for (j, v) in choices {
            groups.entry(j).or_default().push(v);
        }
    }
    groups
}

// Pool votes for the station only. Locate the arrival from the dominant
// platform's own fixes, never from a departure on a different carriageway.
fn arrival(road: &Matched, traces: &[Trace], data: &Direction) -> Option<Vec<Vote>> {
    let mut stations = BTreeMap::new();
    let mut platforms = BTreeMap::new();
    let mut total = 0;
    for t in traces {
        if let Some((station, stop)) = t.destination {
            let w = DAY_WEIGHTS[t.age];
            *stations.entry(station).or_insert(0) += w;
            *platforms.entry((station, stop)).or_insert(0) += w;
            total += w;
        }
    }
    let (station, support) = stations.into_iter().max_by_key(|v| v.1)?;
    if support * 2 <= total {
        return None;
    }
    let (destination, weight) = platforms
        .into_iter()
        .filter(|&((id, _), _)| id == station)
        .max_by_key(|v| v.1)?;
    if weight * 2 <= support {
        return None;
    }

    let path = Path::new(&road.points);
    let end = *road.points.last()?;
    let mut votes = vec![];
    for t in traces.iter().filter(|t| t.destination == Some(destination)) {
        let i = t.points.len() - 1;
        let Some(mut vote) = unused(data, t, i) else {
            continue;
        };
        vote.offset = end.distance(vote.p);
        if !(45. ..=350.).contains(&vote.offset)
            || path.project(vote.p).distance < vote.offset - 15.
        {
            continue;
        }
        if (0..i)
            .rev()
            .take_while(|&k| t.times[i] - t.times[k] <= 180)
            .any(|k| {
                let q = path.project(t.points[k]);
                q.distance <= 35. && path.length() - q.along <= 250.
            })
        {
            votes.push(vote);
        }
    }
    // A dense group at an earlier light must not truncate the arrival.
    // Find the furthest repeated position, ignoring isolated outliers.
    votes.sort_by(|a, b| b.offset.total_cmp(&a.offset));
    let edge = votes
        .iter()
        .find(|seed| votes.iter().filter(|v| v.p.distance(seed.p) <= 30.).count() >= MIN_TRIPS)?
        .p;
    votes.retain(|v| v.p.distance(edge) <= 30.);
    Some(votes)
}

// Compare the same fixes on both paths, including those on the original
// road. Cap distances for outliers and veto losses on the most recent day.
fn improves(old: &Matched, new: &Matched, data: &Direction, selected: &[&Vote]) -> bool {
    let before = Path::new(&old.points);
    let after = Path::new(&new.points);
    let mut wins = 0;
    let mut fresh = 0;
    for v in selected {
        let d = after.project(v.p).distance;
        if d <= 20. && before.project(v.p).distance > d + 8. {
            wins += 1;
            fresh += usize::from(v.day == 0);
        }
    }
    wins >= MIN_TRIPS && fresh >= 3 && better_fit(&before, &after, data)
}

pub(super) fn better_fit(before: &Path, after: &Path, data: &Direction) -> bool {
    let mut gain = 0.;
    let mut total_gain = 0.;
    let mut recent = 0.;
    for &(p, _, day) in &data.gps {
        let a = before.project(p).distance;
        let b = after.project(p).distance;
        total_gain += (a - b) * DAY_WEIGHTS[day] as f64;
        let delta = a.min(60.) - b.min(60.);
        gain += delta * DAY_WEIGHTS[day] as f64;
        if day == 0 {
            recent += delta;
        }
    }
    gain > 0. && total_gain > 0. && recent >= 0.
}

pub(super) fn repair(
    graph: &Network,
    anchors: &mut Vec<Point>,
    traces: &[Trace],
    data: &mut Direction,
    original: &[Path],
    check_end: bool,
) -> Matched {
    let mut road = graph.match_route(anchors);
    if traces.len() < MIN_TRIPS || road.points.len() < 2 {
        return road;
    }
    let mut groups = bends(&road, traces, data);
    if check_end {
        if let Some(votes) = arrival(&road, traces, data) {
            groups.insert(anchors.len(), votes);
        }
    }
    // Work backwards so earlier anchor indices remain valid.
    for (j, votes) in groups.into_iter().rev() {
        if votes.len() < MIN_TRIPS {
            continue;
        }
        let (center, selected, spread) = consensus(&votes, MIN_TRIPS);
        if selected.len() < MIN_TRIPS
            || spread > 20
            || selected.iter().filter(|v| v.day == 0).count() < 3
        {
            continue;
        }
        let end = j == anchors.len();
        let mut proposal = anchors.clone();
        proposal.insert(j, center);
        let new = graph.match_route(&proposal);
        let from = road.anchors[j - 1];
        let to = if end { from } else { road.anchors[j] };
        let until = new.anchors[if end { j } else { j + 1 }];
        if new.anchors[j - 1] != from
            || new.points[..=from] != road.points[..=from]
            || (!end && new.points[until..] != road.points[to..])
            || new.unmatched.iter().any(|&v| (from..until).contains(&v))
            || new.points[new.anchors[j]].distance(center) > 18.
        {
            continue;
        }
        let length = Path::new(&new.points[from..=until]).length();
        let base = if end {
            road.points[from].distance(center)
        } else {
            Path::new(&road.points[from..=to]).length()
        };
        if length > base * 1.65 + 30. || !improves(&road, &new, data, &selected) {
            continue;
        }
        let mut c = cluster(&votes, original, data, MIN_TRIPS);
        c.reason = if end { "arrival" } else { "recovered" };
        c.affected = Some([new.points[from], new.points[until]]);
        data.clusters.push(c);
        *anchors = proposal;
        road = new;
    }
    road
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strong_historical_support_cannot_override_a_return_to_the_old_road() {
        let line = |lat| Matched {
            points: vec![Point(11., lat), Point(11.01, lat)],
            ..Default::default()
        };
        let (old, new) = (line(49.45), line(49.451));
        let mut data = Direction::default();
        let votes: Vec<_> = (0..30)
            .map(|index| {
                let day = usize::from(index >= 3);
                data.gps.push((new.points[0], None, day));
                Vote {
                    p: new.points[0],
                    index,
                    day,
                    offset: 0.,
                }
            })
            .collect();
        let selected = votes.iter().collect::<Vec<_>>();
        assert!(improves(&old, &new, &data, &selected));
        data.gps.extend([(old.points[0], None, 0); 4]);
        assert!(!improves(&old, &new, &data, &selected));
    }
}
