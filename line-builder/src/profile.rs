//! Combine asynchronous observations on a common distance axis. A time
//! interval constrains the sum of travel times through all overlapping
//! sections. It is not a measurement of instantaneous speed at either end.
use crate::geometry::Path;
use crate::osm::Matched;
use crate::reconstruction::{Trips, DAY, DAY_WEIGHTS};
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};

#[cfg(test)]
mod tests;

#[derive(Serialize)]
pub struct Profile {
    sections: Vec<Section>,
    signals: Vec<Signal>,
    pub curve: Vec<(f64, f64)>,
}

#[derive(Serialize)]
struct Section {
    from: usize,
    to: usize,
    osm: bool,
    limit: Option<u8>,
    metres: f64,
    trips: usize,
    local_trips: usize,
    // Observed interval statistics and fitted local travel speed (km/h).
    speed: Option<Stats>,
    fitted: Option<f64>,
    // Interpolation uses a route-wide fallback where no local fit exists.
    // Signal waits are separate vertical steps in the time curve.
    seconds: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fallback_kmh: Option<f64>,
}

#[derive(Serialize)]
struct Signal {
    vertex: usize,
    node: i64,
    passes: usize,
    wait: Option<Stats>,
    comparison_trips: usize,
    crossing_delay: Option<f64>,
    expected_seconds: Option<f64>,
}

#[derive(Serialize)]
struct Stats {
    samples: usize,
    min: f64,
    max: f64,
    avg: f64,
    median: f64,
    p90: f64,
    p99: f64,
}

fn rounded(v: f64) -> f64 {
    (v * 10.).round() / 10.
}

fn stats(samples: &mut [(f64, f64)]) -> Option<Stats> {
    if samples.is_empty() {
        return None;
    }
    samples.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total: f64 = samples.iter().map(|s| s.1).sum();
    let quantile = |fraction: f64| {
        let mut sum = 0.;
        for &(value, weight) in samples.iter() {
            sum += weight;
            if sum >= total * fraction {
                return rounded(value);
            }
        }
        rounded(samples.last().unwrap().0)
    };
    Some(Stats {
        samples: samples.len(),
        min: rounded(samples[0].0),
        max: rounded(samples.last().unwrap().0),
        avg: rounded(samples.iter().map(|(v, w)| v * w).sum::<f64>() / total),
        median: quantile(0.5),
        p90: quantile(0.9),
        p99: quantile(0.99),
    })
}

struct Interval {
    parts: Vec<(usize, f64)>, // section and metres covered
    seconds: f64,
    weight: f64,
    trip: u64,
    crossings: Vec<usize>,
}

// Estimate the extra time at a single signal using other vehicles that
// reported on the same road sections without crossing any signal. Avoid
// attributing a whole slow interval to multiple traffic lights.
fn estimate_crossings(sections: &[Section], signals: &mut [Signal], intervals: &mut [Interval]) {
    let mut controls = vec![vec![]; sections.len()];
    let mut trips = vec![HashSet::new(); sections.len()];
    for iv in intervals.iter().filter(|iv| iv.crossings.is_empty()) {
        let length: f64 = iv.parts.iter().map(|p| p.1).sum();
        let pace = iv.seconds / length;
        for &(i, d) in &iv.parts {
            controls[i].push((pace * 1000., iv.weight * d / length));
            trips[i].insert(iv.trip);
        }
    }
    let baseline: Vec<_> = controls
        .iter_mut()
        .zip(trips)
        .map(|(samples, ids)| {
            if ids.len() < 5 {
                None
            } else {
                stats(samples).map(|s| s.avg / 1000.)
            }
        })
        .collect();
    let mut comparisons = vec![BTreeMap::new(); signals.len()];
    for iv in intervals.iter() {
        let [light] = iv.crossings.as_slice() else {
            continue;
        };
        let mut covered = 0.;
        let mut length = 0.;
        let mut seconds = 0.;
        for &(i, d) in &iv.parts {
            length += d;
            if let Some(pace) = baseline[i] {
                covered += d;
                seconds += d * pace;
            }
        }
        if covered >= length * 0.8 && length <= 400. {
            let extra = (iv.seconds - seconds * length / covered).clamp(-25., 45.);
            comparisons[*light].insert(iv.trip, (extra, iv.weight));
        }
    }
    for (light, group) in signals.iter_mut().zip(comparisons) {
        light.comparison_trips = group.len();
        if group.len() < 20 {
            continue;
        }
        let mut samples: Vec<_> = group.into_values().collect();
        let residual = stats(&mut samples).unwrap();
        if residual.avg >= 3. && residual.median >= 1. {
            light.crossing_delay = Some(residual.avg);
        }
    }
    // Remove the inferred component before fitting: the curve will add
    // this time back once, at the stop line. Explicit dwells never entered fit().
    for iv in intervals {
        let delay: f64 = iv
            .crossings
            .iter()
            .filter_map(|&j| signals[j].crossing_delay)
            .sum();
        iv.seconds -= delay.min(iv.seconds * 0.6);
    }
}

fn fit(sections: &mut [Section], observations: &[Interval]) {
    // Regularised least squares on seconds/metre. Bound each step by the
    // weighted row sum of the normal matrix. Limit isolated delay spikes.
    // Long intervals cannot uniquely identify the speed on a short edge.
    // Prevent implausible compensating peaks without editing observed stats.
    let ceilings: Vec<_> = sections
        .iter()
        .map(|s| {
            let empirical = s.speed.as_ref().map_or(50., |v| v.p90 * 1.35);
            let limit = s.limit.map_or(80., f64::from);
            empirical.min(limit).clamp(5., 90.)
        })
        .collect();
    let prior: Vec<_> = sections
        .iter()
        .zip(&ceilings)
        .map(|(s, &cap)| 3.6 / s.speed.as_ref().map_or(25., |v| v.median).clamp(5., cap))
        .collect();
    let mut pace = prior.clone();
    for _ in 0..40 {
        let mut delta = vec![0.; sections.len()];
        let mut scale = vec![0.; sections.len()];
        for interval in observations {
            let prediction: f64 = interval.parts.iter().map(|&(i, d)| pace[i] * d).sum();
            let residual = (interval.seconds - prediction).clamp(-12., 12.);
            let length: f64 = interval.parts.iter().map(|v| v.1).sum();
            for &(i, d) in &interval.parts {
                delta[i] += interval.weight * d * residual;
                scale[i] += interval.weight * d * length;
            }
        }
        for i in 0..sections.len() {
            if scale[i] > 0. {
                // Shrink most strongly where few journeys have an endpoint
                // in the section and only long through-intervals constrain it.
                let shrink = 0.20 / (1. + sections[i].local_trips as f64).sqrt();
                pace[i] = (pace[i]
                    + (delta[i] / scale[i] + shrink * (prior[i] - pace[i])) / (1. + shrink))
                    .clamp(3.6 / ceilings[i], 3.6 / 5.);
            }
        }
    }
    for (s, p) in sections.iter_mut().zip(pace) {
        if s.trips >= 3 && s.osm {
            s.fitted = Some(rounded(3.6 / p));
        }
    }
}

impl Profile {
    pub fn measure(route: &Matched, trips: &Trips, as_of: u32) -> Self {
        let path = Path::new(&route.points);
        let mut signals: Vec<Signal> = vec![];
        for &(vertex, node) in &route.signals {
            // Several signal heads can describe a single stop line.
            if signals
                .last()
                .is_some_and(|s| path.at(vertex) - path.at(s.vertex) < 18.)
            {
                continue;
            }
            signals.push(Signal {
                vertex,
                node,
                passes: 0,
                wait: None,
                comparison_trips: 0,
                crossing_delay: None,
                expected_seconds: None,
            });
        }
        let mut sections = Vec::new();
        let mut start = 0;
        for i in 1..route.points.len() {
            let length = path.at(i) - path.at(start);
            let osm = route.unmatched.binary_search(&(i - 1)).is_err();
            if length < 30.
                && i + 1 < route.points.len()
                && osm
                && !route.unmatched.contains(&i)
                && route.limits[i - 1] == route.limits[i]
                && !signals.iter().any(|s| s.vertex == i)
            {
                continue;
            }
            sections.push(Section {
                from: start,
                to: i,
                metres: rounded(length),
                osm,
                limit: route.limits[i - 1],
                speed: None,
                fitted: None,
                seconds: None,
                fallback_kmh: None,
                trips: 0,
                local_trips: 0,
            });
            start = i;
        }

        let mut samples = vec![vec![]; sections.len()];
        let mut passages = vec![BTreeMap::new(); signals.len()];
        // Flag stretches repeatedly reported as stops. A bus boarding
        // passengers next to a traffic light is not a red-light sample.
        let mut stops = vec![0usize; (path.length() / 10.) as usize + 1];
        for obs in trips.values() {
            let mut seen = HashSet::new();
            for o in obs.iter().filter(|o| o.at_stop) {
                let q = path.project(o.p);
                if q.distance <= 20. {
                    seen.insert((q.along / 10.) as usize);
                }
            }
            for index in seen {
                stops[index] += 1;
            }
        }
        let mut intervals = vec![];
        for (&trip, obs) in trips {
            let mut covered = HashSet::new();
            let mut local = HashSet::new();
            let mut waiting = BTreeMap::<usize, f64>::new();
            let mut previous = None;
            for (index, o) in obs.iter().enumerate() {
                if o.time > as_of || as_of - o.time >= 7 * DAY {
                    continue;
                }
                let q = path.project(o.p);
                if q.distance > 25. {
                    previous = None;
                    continue;
                }
                // VMI can repeat the last fix with a new timestamp after
                // losing the previous-time link. The following interval
                // then includes movement from before its reported start.
                let stale = o.previous == 0 && index > 0 && obs[index - 1].p == o.p;
                let Some((a, x, stale_start)) = previous.replace((o, q.along, stale)) else {
                    continue;
                };
                let dt = o.time.saturating_sub(a.time);
                if !(4..=70).contains(&dt) || o.previous != a.time {
                    continue;
                }
                let y = q.along;
                let weight = DAY_WEIGHTS[((as_of - o.time) / DAY) as usize] as f64;
                let same_leg = a.current_stop != 0
                    && a.next_stop != 0
                    && a.current_stop == o.current_stop
                    && a.next_stop == o.next_stop;
                let index = (x / 10.) as usize;
                let dwell = !a.at_stop
                    && !o.at_stop
                    && same_leg
                    && a.p.distance(o.p) < 8.
                    && (y - x).abs() < 9.
                    && stops[index.saturating_sub(1)..(index + 2).min(stops.len())]
                        .iter()
                        .all(|n| *n < 3);
                if dwell {
                    // One near-stationary interval can belong to at most one signal.
                    if let Some((j, _)) = signals
                        .iter()
                        .enumerate()
                        .filter(|(_, s)| {
                            let distance = path.at(s.vertex) - x;
                            (-5. ..=35.).contains(&distance)
                        })
                        .min_by(|(_, s), (_, t)| {
                            (path.at(s.vertex) - x)
                                .abs()
                                .total_cmp(&(path.at(t.vertex) - x).abs())
                        })
                    {
                        *waiting.entry(j).or_default() += dt as f64;
                    }
                    continue;
                }
                let length = y - x;
                let speed = length * 3.6 / dt as f64;
                if length < 12. || !(3. ..=100.).contains(&speed) || length > 650. {
                    continue;
                }
                let first = sections.partition_point(|s| path.at(s.to) <= x);
                let mut parts = vec![];
                for (i, s) in sections.iter().enumerate().skip(first) {
                    if path.at(s.from) >= y {
                        break;
                    }
                    if !s.osm {
                        parts.clear();
                        break;
                    }
                    let overlap = y.min(path.at(s.to)) - x.max(path.at(s.from));
                    parts.push((i, overlap));
                }
                if parts.is_empty() {
                    continue;
                }
                let mut crossings = vec![];
                for (j, s) in signals.iter().enumerate() {
                    let location = path.at(s.vertex);
                    if x < location && y >= location {
                        crossings.push(j);
                    }
                    if x <= location + 5. && y > location + 5. {
                        passages[j]
                            .entry(trip)
                            .or_insert((waiting.remove(&j).unwrap_or_default(), weight));
                    }
                }
                if stale_start || !same_leg || a.at_stop || o.at_stop {
                    continue;
                }
                local.insert(parts[0].0);
                local.insert(parts.last().unwrap().0);
                for &(i, _) in &parts {
                    samples[i].push((speed, weight));
                    covered.insert(i);
                }
                intervals.push(Interval {
                    parts,
                    seconds: dt as f64,
                    weight,
                    trip,
                    crossings,
                });
            }
            for i in covered {
                sections[i].trips += 1;
            }
            for i in local {
                sections[i].local_trips += 1;
            }
        }
        for (s, mut values) in sections.iter_mut().zip(samples) {
            s.speed = stats(&mut values);
        }
        estimate_crossings(&sections, &mut signals, &mut intervals);
        fit(&mut sections, &intervals);
        for (signal, passes) in signals.iter_mut().zip(passages) {
            signal.passes = passes.len();
            let mut waits: Vec<_> = passes.values().copied().filter(|v| v.0 > 0.).collect();
            signal.wait = stats(&mut waits);
            if waits.len() >= 3 && passes.len() >= 10 {
                let total: f64 = passes.values().map(|v| v.1).sum();
                signal.expected_seconds = Some(rounded(
                    waits.iter().map(|(v, w)| v.min(90.) * w).sum::<f64>() / total,
                ));
            }
            if let Some(delay) = signal.crossing_delay {
                signal.expected_seconds =
                    Some(rounded(delay + signal.expected_seconds.unwrap_or_default()));
            }
        }
        // Time along the path in seconds. A vertical step represents an
        // expected wait. The live consumer clips this curve between stops.
        let mut curve = vec![(0., 0.)];
        let mut seconds = 0.;
        let mut typical: Vec<_> = sections
            .iter()
            .filter_map(|s| s.fitted.map(|v| (v, s.metres)))
            .collect();
        let fallback = stats(&mut typical).map_or(25., |s| s.median);
        for s in &mut sections {
            let speed = s
                .fitted
                .unwrap_or_else(|| s.limit.map_or(fallback, |v| fallback.min(f64::from(v))));
            let duration = (path.at(s.to) - path.at(s.from)) * 3.6 / speed;
            if !typical.is_empty() {
                s.seconds = Some(duration);
                if s.fitted.is_none() {
                    s.fallback_kmh = Some(speed);
                }
            }
            seconds += duration;
            let fraction = path.at(s.to) / path.length();
            curve.push((fraction, seconds));
            if let Some(wait) = signals
                .iter()
                .find(|l| l.vertex == s.to)
                .and_then(|l| l.expected_seconds)
            {
                seconds += wait;
                curve.push((fraction, seconds));
            }
        }
        if typical.is_empty() {
            curve.clear();
        }
        Self {
            sections,
            signals,
            curve,
        }
    }
}
