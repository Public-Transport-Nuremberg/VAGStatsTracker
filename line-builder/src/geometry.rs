use serde::{Deserialize, Serialize};

// Local equirectangular approximation around Nürnberg. All public coordinates
// stay in WGS84 [longitude, latitude].
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct Point(pub f64, pub f64);

impl Point {
    pub fn local(self) -> bool {
        (10.4..=11.8).contains(&self.0) && (49.0..=50.0).contains(&self.1)
    }
    fn delta(self, other: Self) -> (f64, f64) {
        ((self.0 - other.0) * 72300., (self.1 - other.1) * 111200.)
    }
    pub fn d2(self, other: Self) -> f64 {
        let (x, y) = self.delta(other);
        x * x + y * y
    }
    pub fn distance(self, other: Self) -> f64 {
        self.d2(other).sqrt()
    }
    pub fn rounded(self) -> Self {
        Self((self.0 * 1e6).round() / 1e6, (self.1 * 1e6).round() / 1e6)
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Projection {
    pub point: Point,
    pub distance: f64,
    pub along: f64,
    pub segment: usize,
}

pub struct Path<'a> {
    pub points: &'a [Point],
    lengths: Vec<f64>,
}

impl<'a> Path<'a> {
    pub fn new(points: &'a [Point]) -> Self {
        let mut lengths = vec![0.];
        for pair in points.windows(2) {
            lengths.push(lengths.last().unwrap() + pair[0].distance(pair[1]));
        }
        Self { points, lengths }
    }
    pub fn length(&self) -> f64 {
        *self.lengths.last().unwrap()
    }

    pub fn at(&self, vertex: usize) -> f64 {
        self.lengths[vertex]
    }

    // Only borrow VAG vertices for short holes with two close GPS anchors.
    pub fn bridge(&self, a: Point, b: Point, allow_reverse: bool) -> Option<Vec<Point>> {
        let (mut start, mut end) = (self.project(a), self.project(b));
        if start.distance.max(end.distance) > 40. {
            return None;
        }
        let reversed = start.along > end.along;
        if reversed && !allow_reverse {
            return None;
        }
        if reversed {
            std::mem::swap(&mut start, &mut end);
        }
        let distance = a.distance(b);
        if !(distance * 0.7..=distance * 1.6).contains(&(end.along - start.along)) {
            return None;
        }
        let mut points = self.points[start.segment + 1..end.segment + 1].to_vec();
        if reversed {
            points.reverse();
        }
        Some(points)
    }

    pub fn project(&self, p: Point) -> Projection {
        let mut best = Projection {
            point: self.points[0],
            segment: 0,
            along: 0.,
            distance: f64::INFINITY,
        };
        for (i, pair) in self.points.windows(2).enumerate() {
            let [a, b] = [pair[0], pair[1]];
            let (x, y) = b.delta(a);
            let (u, v) = p.delta(a);
            let t = ((x * u + y * v) / (x * x + y * y).max(1e-10)).clamp(0., 1.);
            let q = Point(a.0 + t * (b.0 - a.0), a.1 + t * (b.1 - a.1));
            let d2 = p.d2(q);
            if d2 < best.distance {
                best = Projection {
                    point: q,
                    segment: i,
                    along: self.lengths[i] + t * (self.lengths[i + 1] - self.lengths[i]),
                    distance: d2,
                };
            }
        }
        best.distance = best.distance.sqrt();
        best
    }
}
