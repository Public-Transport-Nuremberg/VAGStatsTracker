//! A new terminus does not rejoin the old polyline. Require the two
//! directions to agree on a substantial, current, connected track segment.
use super::{BTreeMap, Cluster, Direction, Network, Path, Point, Projection, TRAM_OFFSET};

type End = Option<(Projection, Vec<Point>)>;

struct Branch {
    direction: String,
    anchor: Projection,
    indices: Vec<usize>,
    points: Vec<Point>,
}

fn branch(dir: &str, clusters: &[Cluster], start: bool) -> Option<Branch> {
    let reliable: Vec<_> = clusters
        .iter()
        .enumerate()
        .filter(|(_, c)| c.votes >= 8 && c.spread <= 25)
        .map(|(i, _)| i)
        .collect();
    let near: Vec<_> = reliable
        .iter()
        .copied()
        .filter(|&i| clusters[i].projection.unwrap().distance <= 40.)
        .collect();
    let first = *near.first()?;
    let last = *near.last()?;
    let change = clusters[last].projection?.along - clusters[first].projection?.along;
    if change.abs() < 250. {
        return None;
    }
    let before = start == (change > 0.);
    let anchor = clusters[if before { first } else { last }].projection?;
    let mut indices: Vec<_> = reliable
        .into_iter()
        .filter(|&i| if before { i < first } else { i > last })
        .collect();
    if before {
        indices.reverse();
    }
    let mut points = vec![anchor.point];
    let mut recent = 0;
    for &i in &indices {
        let c = &clusters[i];
        if points.last()?.distance(c.center) > 550. {
            return None;
        }
        if c.projection?.distance >= TRAM_OFFSET && c.recent >= 3 {
            recent += 1;
        }
        points.push(c.center);
    }
    if recent < 3 || anchor.point.distance(*points.last()?) < 300. {
        return None;
    }
    Some(Branch {
        direction: dir.to_owned(),
        anchor,
        indices,
        points,
    })
}

fn extend(start: bool, directions: &mut BTreeMap<String, Direction>, tracks: &Network) -> End {
    let mut branches: Vec<_> = directions
        .iter()
        .filter_map(|(dir, data)| branch(dir, &data.clusters, start))
        .collect();
    if branches.len() != 2 {
        return None;
    }
    if (branches[0].anchor.along - branches[1].anchor.along).abs() > 100.
        || branches[0]
            .points
            .last()?
            .distance(*branches[1].points.last()?)
            > 300.
    {
        return None;
    }
    branches.sort_by(|a, b| {
        Path::new(&b.points)
            .length()
            .total_cmp(&Path::new(&a.points).length())
    });
    // At a turning loop, arrivals can end on a different track from
    // departures. Try joining the two platforms through the loop first.
    let arrival = branches
        .iter()
        .position(|b| b.indices.first() < b.indices.last())?;
    let departure = 1 - arrival;
    let target = *branches[departure].points.last()?;
    let incoming = &branches[arrival].points;
    let join_loop = Path::new(incoming).project(target).distance > 45.
        && Path::new(&branches[departure].points)
            .project(*incoming.last()?)
            .distance
            > 45.;
    let mut options = vec![(0, false), (1, false)];
    if join_loop {
        options.insert(0, (arrival, true));
    }
    for (index, append_target) in options {
        let main = &branches[index];
        let other = &branches[1 - index];
        let mut points = main.points.clone();
        if append_target {
            points.push(target);
        }
        // Branch indices are ordered outwards from the VAG junction.
        // Match a departing tram in its actual order before reversing
        // the resulting geometry back into the common corridor.
        let departing = index == departure;
        if departing {
            points.reverse();
        }
        let mut matched = tracks.match_tracks(&points);
        if departing {
            matched.points.reverse();
            matched.anchors.reverse();
            for i in &mut matched.anchors {
                *i = matched.points.len() - 1 - *i;
            }
        }
        let path = Path::new(&matched.points);
        if !matched.unmatched.is_empty()
            || path.length() > Path::new(&points).length() * 1.25
            || matched.points[0].distance(main.anchor.point) > 30.
        {
            continue;
        }
        let corroborating: Vec<_> = other
            .indices
            .iter()
            .filter_map(|&i| {
                let q = path.project(directions[&other.direction].clusters[i].center);
                (q.distance <= 50.).then_some((i, q))
            })
            .collect();
        if corroborating.len() * 4 < other.indices.len() * 3
            || corroborating.last()?.1.along < path.length() * 0.75
        {
            continue;
        }
        for (&i, &at) in main.indices.iter().zip(&matched.anchors[1..]) {
            let c = &mut directions.get_mut(&main.direction)?.clusters[i];
            c.reason = "extension";
            c.matched = Some(matched.points[at]);
        }
        for (i, q) in corroborating {
            let c = &mut directions.get_mut(&other.direction)?.clusters[i];
            c.reason = "confirmed";
            let pair = &matched.points[q.segment..=q.segment + 1];
            c.matched = pair
                .iter()
                .copied()
                .min_by(|a, b| a.d2(c.center).total_cmp(&b.d2(c.center)));
        }
        return Some((main.anchor, matched.points));
    }
    None
}

pub(super) fn extensions(
    directions: &mut BTreeMap<String, Direction>,
    tracks: Option<&Network>,
) -> (End, End) {
    let Some(tracks) = tracks else {
        return (None, None);
    };
    (
        extend(true, directions, tracks),
        extend(false, directions, tracks),
    )
}

// Determine the order from the shared, observed portion. The VAG polyline
// can be oriented either way and a duty can begin short of the terminus.
fn forward(data: &Direction) -> Option<bool> {
    let mut along = data
        .clusters
        .iter()
        .filter(|c| c.votes >= 8)
        .filter_map(|c| c.projection.filter(|p| p.distance <= 40.).map(|p| p.along));
    let first = along.next()?;
    let delta = along.next_back()? - first;
    (delta.abs() > 250.).then_some(delta > 0.)
}

fn platform(data: &Direction, end: Point) -> Point {
    data.clusters
        .iter()
        .find(|c| c.votes >= 8 && c.recent >= 3)
        .filter(|c| c.center.distance(end) < 150.)
        .map_or(end, |c| c.center)
}

pub(super) fn directed(
    corridor: &[Point],
    directions: &mut BTreeMap<String, Direction>,
    tracks: &Network,
) -> Option<[super::Route; 2]> {
    let h = forward(directions.get("H")?)?;
    let r = forward(directions.get("R")?)?;
    let order = if h { ["H", "R"] } else { ["R", "H"] };
    if h == r {
        return None;
    }
    let path = Path::new(corridor);
    let ends = [
        platform(&directions[order[0]], corridor[0]),
        platform(&directions[order[1]], *corridor.last()?),
    ];
    let observations = order.map(|dir| {
        directions[dir]
            .clusters
            .iter()
            .filter(|c| c.votes >= 8 && c.recent >= 3 && c.spread <= 25)
            .map(|c| c.center)
            .collect::<Vec<_>>()
    });
    let [a, b] = tracks.rotation(ends, &path, [&observations[0], &observations[1]])?;
    let mut pair = [(order[0], a), (order[1], b)].map(|(dir, points)| super::Route {
        variant_days: vec![],
        direction: Some(dir.to_owned()),
        points,
        profile: None,
    });
    for route in &pair {
        let p = Path::new(&route.points);
        // Check both ways: a valid rail path can still skip an entire
        // branch, or take an unnecessary diversion through a depot.
        if !(0.9 * path.length()..=path.length() * 1.1 + 200.).contains(&p.length())
            || corridor
                .iter()
                .any(|&q| p.project(q).distance > TRAM_OFFSET)
            || route
                .points
                .iter()
                .any(|&q| path.project(q).distance > TRAM_OFFSET)
        {
            return None;
        }
    }
    for route in &mut pair {
        let data = directions.get_mut(route.direction.as_ref()?)?;
        let rail = Path::new(&route.points);
        let mut anchors = Vec::new();
        for c in &mut data.clusters {
            let guide = c.votes >= 8 && c.recent >= 3 && c.spread <= 25;
            let extension = matches!(c.reason, "extension" | "confirmed" | "detour");
            if !guide && !extension {
                continue;
            }
            let q = rail.project(c.center);
            if q.distance > 35. {
                if extension {
                    c.matched = None;
                    c.reason = "unconfirmed";
                }
                continue;
            }
            if !extension {
                c.reason = "track";
            }
            c.matched = Some(q.point.rounded());
            anchors.push((q.along, q.point.rounded()));
        }
        anchors.extend(
            route
                .points
                .iter()
                .enumerate()
                .map(|(i, &point)| (rail.at(i), point)),
        );
        anchors.sort_by(|a, b| a.0.total_cmp(&b.0));
        route.points = anchors.into_iter().map(|(_, p)| p).collect();
        route.points.dedup();
    }
    Some(pair)
}
