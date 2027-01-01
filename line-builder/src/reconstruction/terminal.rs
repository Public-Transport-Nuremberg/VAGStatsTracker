//! A journey often stops reporting before reaching its final platform.
//! Extend the ordering trace only when other arrivals support a road to it.
use super::{consensus, Network, Observation, Path, Point, Trace, Trips, Vote, DAY, DAY_WEIGHTS};
use std::collections::BTreeMap;

fn vote(o: &Observation, as_of: u32) -> Option<Vote> {
    let day = (as_of.checked_sub(o.time)? / DAY) as usize;
    (day < DAY_WEIGHTS.len()).then_some(Vote {
        p: o.p,
        day,
        index: 0,
        offset: 0.,
    })
}

// A departure at the exact same platform can locate an arrival, including
// across directions. Never transfer road geometry from the departing trip.
pub(super) fn platforms(archive: &BTreeMap<String, Trips>, as_of: u32) -> BTreeMap<u64, Point> {
    let mut stops = BTreeMap::<u64, Vec<Vote>>::new();
    for trip in archive.values().flat_map(|trips| trips.values()) {
        let first = trip
            .iter()
            .filter(|o| vote(o, as_of).is_some())
            .min_by_key(|o| o.time);
        if let Some(o) = first.filter(|o| o.at_stop && o.current_stop != 0) {
            stops
                .entry(o.current_stop)
                .or_default()
                .push(vote(o, as_of).unwrap());
        }
    }
    stops
        .into_iter()
        .filter_map(|(id, votes)| {
            let (p, selected, spread) = consensus(&votes, 3);
            (selected.len() >= 3 && selected.len() * 2 > votes.len() && spread <= 18)
                .then_some((id, p))
        })
        .collect()
}

pub(super) fn approach(
    trips: &Trips,
    template: &Trace,
    platforms: &BTreeMap<u64, Point>,
    graph: &Network,
    as_of: u32,
) -> Option<Vec<Point>> {
    let &end = template.points.last()?;
    let mut arrivals = BTreeMap::<u64, Vec<Vote>>::new();
    for trip in trips.values() {
        let Some(o) = trip.iter().rev().find(|o| vote(o, as_of).is_some()) else {
            continue;
        };
        if o.next_stop != 0 && !o.at_stop {
            arrivals
                .entry(o.next_stop)
                .or_default()
                .push(vote(o, as_of)?);
        }
    }
    let weight = |v: &Vote| DAY_WEIGHTS[v.day];
    let total: usize = arrivals.values().flatten().map(weight).sum();
    let (id, votes) = arrivals
        .iter()
        .max_by_key(|(_, v)| v.iter().map(weight).sum::<usize>())?;
    if votes.iter().map(weight).sum::<usize>() * 2 <= total {
        return None;
    }
    let &target = platforms.get(id)?;
    let gap = end.distance(target);
    if !(30. ..=350.).contains(&gap) {
        return None;
    }

    // Recover bends on terminal approaches. Discard points already explained
    // by the incoming trace, then look for a repeated position off the chord.
    let incoming = Path::new(&template.points[..template.points.len() - 1]);
    let chord_points = [end, target];
    let chord = Path::new(&chord_points);
    let beyond: Vec<_> = votes
        .iter()
        .copied()
        .filter(|v| {
            incoming.project(v.p).distance > 25.
                && v.p.distance(end) > 25.
                && v.p.distance(end) + v.p.distance(target) <= gap * 2.7 + 40.
        })
        .collect();
    if beyond.len() < 3 {
        return None;
    }
    let bends: Vec<_> = beyond
        .iter()
        .copied()
        .filter(|v| chord.project(v.p).distance > 35.)
        .collect();
    let previous = template.points[template.points.len() - 2];
    let mut options = vec![vec![previous, end, target]];
    if bends.len() >= 3 {
        let (bend, selected, _) = consensus(&bends, 3);
        if selected.len() >= 3 {
            options.push(vec![previous, end, bend, target]);
        }
    }
    options.into_iter().find_map(|anchors| {
        let road = graph.match_route(&anchors);
        if !road.unmatched.is_empty() || road.points.last()?.distance(target) > 18. {
            return None;
        }
        let path = Path::new(&road.points);
        let support: Vec<_> = beyond
            .iter()
            .filter(|v| path.project(v.p).distance <= 25.)
            .collect();
        if path.length() - path.at(road.anchors[1]) > gap * 3. + 40.
            || support.len() < 3
            || support.iter().map(|v| weight(v)).sum::<usize>() * 2
                <= beyond.iter().map(weight).sum::<usize>()
        {
            return None;
        }
        Some(road.points[1..].to_vec())
    })
}

pub(super) fn finish(points: &mut Vec<Point>, target: Point, graph: &Network) {
    let last = *points.last().unwrap();
    if !(10. ..=100.).contains(&last.distance(target)) {
        return;
    }
    let probe = graph.match_route(&[points[points.len() - 2], last, target]);
    if probe.unmatched.is_empty() && probe.points.last().unwrap().distance(target) < 10. {
        points.push(target);
    }
}
