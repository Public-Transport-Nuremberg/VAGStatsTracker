use super::{BTreeMap, Direction, Path, Point, Route, Serialize, DAY_WEIGHTS};

#[derive(Serialize)]
pub(super) struct Comparison {
    off_route: f64,
    vag_metres: Option<f64>,
    route_metres: Option<f64>,
    reduction: Option<f64>,
}

#[derive(Default)]
struct Errors {
    weight: f64,
    vag: f64,
    route: f64,
}

fn distance(paths: &[Path], p: Point) -> f64 {
    paths
        .iter()
        .map(|path| path.project(p).distance)
        .fold(f64::INFINITY, f64::min)
}

// Midpoint integration in metres avoids over-weighting a curve merely
// because it has more OSM vertices than a straight stretch.
fn lengths(vag: &[Path], points: &[Point]) -> (f64, f64) {
    let (mut length, mut outside) = (0., 0.);
    for pair in points.windows(2) {
        let (a, b) = (pair[0], pair[1]);
        let d = a.distance(b);
        length += d;
        let steps = (d / 5.).ceil() as usize;
        for i in 0..steps {
            let f = (i as f64 + 0.5) / steps as f64;
            let p = Point(a.0 + f * (b.0 - a.0), a.1 + f * (b.1 - a.1));
            if distance(vag, p) > 30. {
                outside += d / steps as f64;
            }
        }
    }
    (length, outside)
}

impl Errors {
    fn result(&self, lengths: (f64, f64)) -> Option<Comparison> {
        let (length, outside) = lengths;
        if length <= 0. {
            return None;
        }
        let vag = (self.weight > 0.).then(|| self.vag / self.weight);
        let route = (self.weight > 0.).then(|| self.route / self.weight);
        Some(Comparison {
            off_route: (outside / length).min(1.),
            vag_metres: vag,
            route_metres: route,
            reduction: vag
                .filter(|&d| d > 1e-6)
                .map(|_| 1. - self.route / self.vag),
        })
    }
}

pub(super) fn measure(
    vag: &[Path],
    routes: &[Route],
    directions: &BTreeMap<String, Direction>,
) -> BTreeMap<String, Comparison> {
    let mut results = BTreeMap::new();
    if vag.is_empty() || routes.is_empty() {
        return results;
    }
    let lengths: Vec<_> = routes.iter().map(|r| lengths(vag, &r.points)).collect();
    let mut total = Errors::default();
    for (dir, data) in directions {
        // Use the same fallback selection as the map. A stop on the other
        // carriageway must not improve the score for this direction.
        let has_dir = routes.iter().any(|r| r.direction.as_ref() == Some(dir));
        let mut metres = (0., 0.);
        let paths: Vec<_> = routes
            .iter()
            .zip(&lengths)
            .filter(|(r, _)| {
                if has_dir {
                    r.direction.as_ref() == Some(dir)
                } else {
                    r.direction.is_none()
                }
            })
            .map(|(r, len)| {
                metres.0 += len.0;
                metres.1 += len.1;
                Path::new(&r.points)
            })
            .collect();
        if paths.is_empty() {
            continue;
        }
        let mut errors = Errors::default();
        // Compare both geometries on the very same fixes, including points
        // that were not selected for a cluster, with the seven daily weights.
        for &(p, _, day) in &data.gps {
            let weight = DAY_WEIGHTS[day] as f64;
            errors.weight += weight;
            errors.vag += weight * distance(vag, p);
            errors.route += weight * distance(&paths, p);
        }
        total.weight += errors.weight;
        total.vag += errors.vag;
        total.route += errors.route;
        if let Some(result) = errors.result(metres) {
            results.insert(dir.clone(), result);
        }
    }
    let all = lengths
        .iter()
        .fold((0., 0.), |(a, b), (d, out)| (a + d, b + out));
    if let Some(result) = total.result(all) {
        results.insert("all".into(), result);
    }
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    fn line(y: f64) -> Vec<Point> {
        vec![
            Point(11., 49.45 + y / 111200.),
            Point(11.01, 49.45 + y / 111200.),
        ]
    }
    #[test]
    fn compares_directions_on_identical_fixes_and_includes_rejected_points() {
        let baseline = line(0.);
        let routes = [
            Route {
                direction: Some("H".into()),
                variant_days: vec![],
                points: line(40.),
                profile: None,
            },
            Route {
                direction: Some("R".into()),
                variant_days: vec![],
                points: line(0.),
                profile: None,
            },
        ];
        let dirs = BTreeMap::from([
            (
                "H".into(),
                Direction {
                    gps: vec![(line(40.)[0], None, 0), (line(0.)[0], None, 1)],
                    ..Default::default()
                },
            ),
            (
                "R".into(),
                Direction {
                    gps: vec![(line(40.)[0], None, 0)],
                    ..Default::default()
                },
            ),
        ]);
        let result = measure(&[Path::new(&baseline)], &routes, &dirs);
        assert!((result["all"].off_route - 0.5).abs() < 1e-6);
        assert!((result["H"].reduction.unwrap() - 0.5).abs() < 1e-6);
        assert_eq!(result["R"].reduction, Some(0.));
        assert!((result["all"].reduction.unwrap() - 0.25).abs() < 1e-6);
    }

    #[test]
    fn no_false_gain_for_missing_baselines_empty_samples_or_zero_error() {
        let baseline = line(0.);
        let routes = [Route {
            direction: None,
            variant_days: vec![],
            points: line(40.),
            profile: None,
        }];
        assert!(measure(&[], &routes, &BTreeMap::new()).is_empty());
        let results = measure(&[Path::new(&baseline)], &routes, &BTreeMap::new());
        assert_eq!(results["all"].reduction, None);
        assert_eq!(results["all"].vag_metres, None);
        assert_eq!(
            Errors {
                weight: 1.,
                vag: 0.,
                route: 20.
            }
            .result((1., 1.))
            .unwrap()
            .reduction,
            None
        );
        assert_eq!(
            Errors {
                weight: 1.,
                vag: 10.,
                route: 20.
            }
            .result((1., 1.))
            .unwrap()
            .reduction,
            Some(-1.)
        );
    }
}
