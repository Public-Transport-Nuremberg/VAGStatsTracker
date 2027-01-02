const shapes = require('../line_shapes');
const VALID_LINES = new Set(shapes.rails);
const EARTH_RADIUS_METERS = 6371008.8;
const LINE_GEOMETRY_RETRY_MS = 60000;
const MISSING_BUS_RETRY_MS = 3600000;
const lineGeometryCache = new Map();
const lineGeometryRetryAfter = new Map();
const stopProjectionCache = new WeakMap();
const preparedSnapshots = new WeakMap();

const toRadians = (degrees) => degrees * Math.PI / 180;
const clampProgress = (progress) => Math.max(0, Math.min(1, Number(progress) || 0));

const toTimestamp = (value) => {
    if (value === null || value === undefined || value === '' || value === -1 || value === '-1') {
        return null;
    }
    const timestamp = typeof value === 'string' && /^\d+$/.test(value)
        ? Number(value)
        : new Date(value).getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
};

const firstTimestamp = (...values) => {
    for (const value of values) {
        const timestamp = toTimestamp(value);
        if (timestamp !== null) return timestamp;
    }
    return null;
};

const getSegmentStartTime = (trip) => {
    const departureTime = firstTimestamp(trip.AbfahrtszeitIst, trip.AbfahrtszeitSoll);
    const currentArrivalTime = firstTimestamp(trip.AnkunftszeitIst, trip.AnkunftszeitSoll);
    const nextActualArrivalTime = toTimestamp(trip.nextAnkunftszeitIst);
    const nextScheduledArrivalTime = toTimestamp(trip.nextAnkunftszeitSoll);
    const earlyArrival = nextActualArrivalTime !== null && nextScheduledArrivalTime !== null
        ? Math.max(nextScheduledArrivalTime - nextActualArrivalTime, 0)
        : 0;

    if (departureTime === null) return currentArrivalTime;

    const effectiveDepartureTime = departureTime - earlyArrival;
    return currentArrivalTime === null
        ? effectiveDepartureTime
        : Math.max(effectiveDepartureTime, currentArrivalTime);
};

const calculateTripProgress = (trip, now = Date.now()) => {
    const storedProgress = clampProgress(trip.PercentageToNextStop);
    const segmentStartTime = getSegmentStartTime(trip);
    const nextArrivalTime = firstTimestamp(
        trip.nextAnkunftszeitIst,
        trip.nextAnkunftszeitSoll,
        trip.nextAbfahrtszeitIst,
        trip.nextAbfahrtszeitSoll
    );

    if (segmentStartTime === null || nextArrivalTime === null || nextArrivalTime <= segmentStartTime) {
        return storedProgress;
    }

    return clampProgress((Number(now) - segmentStartTime) / (nextArrivalTime - segmentStartTime));
};

const distanceMeters = (point1, point2) => {
    const latitude1 = toRadians(point1[1]);
    const latitude2 = toRadians(point2[1]);
    const latitudeDelta = latitude2 - latitude1;
    const longitudeDelta = toRadians(point2[0] - point1[0]);
    const a = Math.sin(latitudeDelta / 2) ** 2
        + Math.cos(latitude1) * Math.cos(latitude2) * Math.sin(longitudeDelta / 2) ** 2;
    return 2 * EARTH_RADIUS_METERS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

const prepareLineGeometry = (coordinates) => {
    if (!Array.isArray(coordinates) || coordinates.length < 2) return null;

    const points = coordinates.map((coordinate) => [Number(coordinate[0]), Number(coordinate[1])]);
    if (points.some(([longitude, latitude]) => !Number.isFinite(longitude)
        || !Number.isFinite(latitude)
        || longitude < -180
        || longitude > 180
        || latitude < -90
        || latitude > 90)) {
        return null;
    }

    const cumulativeDistances = [0];
    for (let index = 1; index < points.length; index++) {
        cumulativeDistances.push(
            cumulativeDistances[index - 1] + distanceMeters(points[index - 1], points[index])
        );
    }

    return { points, cumulativeDistances };
};

const prepareGeometry = (coordinates) => {
    const lineStrings = Array.isArray(coordinates?.[0]?.[0])
        ? coordinates
        : [coordinates];
    const geometries = lineStrings
        .map(prepareLineGeometry)
        .filter(Boolean);
    return geometries.length > 0 ? geometries : null;
};

// Recover the public segment speed from the original distance/time curve
// before live timing rescales it. Match geometry.rs distances exactly.
function segmentSpeeds(points, curve) {
    let length = 0;
    const edges = new Array(points.length - 1);
    for (let i = 0; i < edges.length; i++) {
        length += Math.hypot((points[i + 1][0] - points[i][0]) * 72300,
            (points[i + 1][1] - points[i][1]) * 111200);
        edges[i] = length;
    }
    let edge = 0;
    for (let i = 1; i < curve.length; i++) {
        const [from, start] = curve[i - 1], [to, end] = curve[i];
        if (to <= from) continue; // Signal wait, no road segment.
        const kmh = (to - from) * length * 3.6 / (end - start);
        const speed = Number.isFinite(kmh) && kmh > 0 ? Math.round(kmh * 10) / 10 : null;
        while (edge < edges.length && edges[edge] <= to * length + 1e-6) edges[edge++] = speed;
    }
    return edges.fill(null, edge);
}

function snapshotGeometry(entry) {
    if (!preparedSnapshots.has(entry)) {
        const prepared = entry.parts.map(({ points, direction, curve, variant_days }) => {
            const geometry = prepareLineGeometry(points);
            if (geometry) {
                geometry.direction = direction;
                if (entry.mode === 'Bus' && direction) {
                    if (curve?.length >= 2) {
                        geometry.curve = curve;
                        geometry.speeds = segmentSpeeds(geometry.points, curve);
                    }
                    if (variant_days?.length) geometry.days = variant_days.map(serviceDate).filter(Boolean);
                }
            }
            return geometry;
        }).filter(Boolean);
        preparedSnapshots.set(entry, prepared.map(part => {
            if (!part.days) return part;
            const mains = prepared.filter(g => !g.days && g.direction === part.direction);
            // The builder only attaches variants to a single continuous main route.
            return mains.length === 1 ? joinBranch(mains[0], part) : part;
        }));
    }
    return preparedSnapshots.get(entry);
}

const getLineGeometry = async (vgn, line, product) => {
    if (!VALID_LINES.has(line) && product !== 'Bus') return null;

    const entry = (await shapes.current())?.routes[line];
    if (entry?.mode === product && entry.parts.length) return snapshotGeometry(entry);

    const cacheKey = `${product}:${line}`;
    if ((lineGeometryRetryAfter.get(cacheKey) || 0) > Date.now()) return null;

    if (!lineGeometryCache.has(cacheKey)) {
        const geometryPromise = Promise.resolve()
            .then(() => vgn.geoLines(line))
            .then((response) => {
                // oepnv-nuremberg also returns plain error objects for missing lines.
                if (response instanceof Error || response?.code >= 400) throw response;
                const geometry = prepareGeometry(response?.Cords ?? response);
                if (!geometry) throw new Error('Invalid line geometry response');
                lineGeometryRetryAfter.delete(cacheKey);
                return geometry;
            })
            .catch((error) => {
                lineGeometryCache.delete(cacheKey);
                // VAG omits night buses from its static collection. The GPS
                // snapshot above takes precedence as soon as it is published.
                if (product === 'Bus' && error?.code === 404 && error.message === 'Line not found') {
                    lineGeometryRetryAfter.set(cacheKey, Date.now() + MISSING_BUS_RETRY_MS);
                    return null;
                }
                lineGeometryRetryAfter.set(cacheKey, Date.now() + LINE_GEOMETRY_RETRY_MS);
                process.log?.warn?.(`Failed to load geometry for ${product} line ${line}: ${error?.message || error?.code || error}`);
                return null;
            });
        lineGeometryCache.set(cacheKey, geometryPromise);
    }

    return lineGeometryCache.get(cacheKey);
};

const projectOntoGeometry = (position, geometry) => {
    const [longitude, latitude] = position;
    const longitudeScale = Math.cos(toRadians(latitude));
    let closest = null;

    for (let index = 0; index < geometry.points.length - 1; index++) {
        const start = geometry.points[index];
        const end = geometry.points[index + 1];
        const dx = (end[0] - start[0]) * longitudeScale;
        const dy = end[1] - start[1];
        const lengthSquared = (dx * dx) + (dy * dy);
        const offsetX = (longitude - start[0]) * longitudeScale;
        const offsetY = latitude - start[1];
        const fraction = lengthSquared === 0
            ? 0
            : Math.max(0, Math.min(1, ((offsetX * dx) + (offsetY * dy)) / lengthSquared));
        const projected = [
            start[0] + ((end[0] - start[0]) * fraction),
            start[1] + ((end[1] - start[1]) * fraction),
        ];
        const squaredDistance = (((longitude - projected[0]) * longitudeScale) ** 2)
            + ((latitude - projected[1]) ** 2);

        if (!closest || squaredDistance < closest.squaredDistance) {
            const segmentLength = geometry.cumulativeDistances[index + 1]
                - geometry.cumulativeDistances[index];
            closest = {
                edge: index,
                distanceAlongLine: geometry.cumulativeDistances[index] + (segmentLength * fraction),
                squaredDistance,
                projected,
            };
        }
    }

    return closest;
};

const getStopProjection = (position, geometry) => {
    if (!stopProjectionCache.has(geometry)) stopProjectionCache.set(geometry, new Map());
    const cache = stopProjectionCache.get(geometry);
    const cacheKey = position.join(',');
    if (!cache.has(cacheKey)) {
        cache.set(cacheKey, projectOntoGeometry(position, geometry));
    }
    return cache.get(cacheKey);
};

const pointAtDistance = (geometry, distanceAlongLine) => {
    const distances = geometry.cumulativeDistances;
    let low = 0;
    let high = distances.length - 1;

    while (low < high - 1) {
        const middle = Math.floor((low + high) / 2);
        if (distances[middle] <= distanceAlongLine) low = middle;
        else high = middle;
    }

    const segmentLength = distances[low + 1] - distances[low];
    const fraction = segmentLength === 0
        ? 0
        : (distanceAlongLine - distances[low]) / segmentLength;
    const start = geometry.points[low];
    const end = geometry.points[low + 1];

    return {
        Longitude: start[0] + ((end[0] - start[0]) * fraction),
        Latitude: start[1] + ((end[1] - start[1]) * fraction),
        SegmentSpeedKmh: geometry.speeds?.[low] ?? null,
    };
};

// The Rust curve maps fractional distance to cumulative seconds. Its inverse
// holds the vehicle at a signal during a vertical (expected wait) step.
function interpolateCurve(curve, value, axis) {
    let lo = 0;
    let hi = curve.length - 1;
    while (lo + 1 < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (curve[mid][axis] <= value) lo = mid;
        else hi = mid;
    }
    const a = curve[lo], b = curve[hi];
    const width = b[axis] - a[axis];
    const f = width > 0 ? clampProgress((value - a[axis]) / width) : 1;
    return a[1 - axis] + f * (b[1 - axis] - a[1 - axis]);
}

function travelDistance(geometry, start, end, progress) {
    if (progress === 0 || progress === 1 || !geometry.curve || end <= start) {
        return start + (end - start) * progress;
    }
    const length = geometry.cumulativeDistances.at(-1);
    const departure = interpolateCurve(geometry.curve, start / length, 0);
    const arrival = interpolateCurve(geometry.curve, end / length, 0);
    // Scale only the stop-to-stop slice to the live departure and arrival.
    const time = departure + (arrival - departure) * progress;
    return Math.max(start, Math.min(end, length * interpolateCurve(geometry.curve, time, 1)));
}

// A VAG service day can extend past midnight. Use the calendar date supplied
// by the trip, independently of server time and daylight saving transitions.
function serviceDate(value) {
    const date = String(value).trim().replace(/^(\d\d)\.(\d\d)\.(\d{4})$/, '$3-$2-$1');
    const match = /^(\d{4})-?(\d\d)-?(\d\d)(?:T.*)?$/.exec(date);
    if (!match) return null;
    const [year, month, day] = match.slice(1).map(Number);
    const utc = new Date(Date.UTC(year, month - 1, day));
    if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) return null;
    return { date: utc.getTime(), weekday: utc.getUTCDay() };
}

// Only connect the two endpoints certified by the builder (15 m tolerance).
// Interior crossings and the unused part of a short working are not edges.
function joinBranch(main, branch) {
    const junction = point => {
        const q = projectOntoGeometry(point, main);
        return distanceMeters(point, q.projected) <= 15 ? q : null;
    };
    const entry = junction(branch.points[0]);
    const exit = junction(branch.points.at(-1));
    const from = entry?.distanceAlongLine ?? 0;
    const total = main.cumulativeDistances.at(-1);
    const to = exit?.distanceAlongLine ?? total;
    if ((!entry && !exit) || (entry && exit && from >= to)) return branch;

    const points = main.points.filter((_, i) => main.cumulativeDistances[i] < from);
    const first = points.length;
    points.push(...branch.points);
    const last = points.length - 1;
    if (entry) points[first] = entry.projected;
    if (exit) points[last] = exit.projected;
    points.push(...main.points.filter((_, i) => main.cumulativeDistances[i] > to));
    const route = prepareLineGeometry(points);
    route.direction = branch.direction;
    route.days = branch.days;
    if (!main.curve && !branch.curve) return route;

    // Keep edge speeds aligned with the same prefix, branch and suffix.
    // The artificial 25 km/h timing for unprofiled parts stays internal.
    route.speeds = Array.from({ length: points.length - 1 }, (_, i) => {
        if (i < first) return main.speeds?.[i];
        if (i < last) return branch.speeds?.[i - first];
        return main.speeds?.[main.points.length - points.length + i];
    });

    // Clip each source profile before concatenating seconds. Keep vertical
    // signal waits once, on the incoming slice. Normalise distance only.
    const distances = route.cumulativeDistances;
    const length = distances.at(-1);
    route.curve = [[0, 0]];
    function append(source, start, end, left, right) {
        if (right <= left || end <= start) return;
        const seconds = route.curve.at(-1)[1];
        if (!source.curve) {
            // Same unmeasured speed as the Rust profile builder.
            route.curve.push([right / length, seconds + (right - left) * 3.6 / 25]);
            return;
        }
        const offset = interpolateCurve(source.curve, start, 0);
        for (const [fraction, time] of source.curve) {
            if (fraction <= start || fraction > end) continue;
            const distance = left + (right - left) * ((fraction - start) / (end - start));
            route.curve.push([distance / length, seconds + time - offset]);
        }
        if (route.curve.at(-1)[0] < right / length) {
            route.curve.push([right / length, seconds + interpolateCurve(source.curve, end, 0) - offset]);
        }
    }
    append(main, 0, from / total, 0, distances[first]);
    append(branch, 0, 1, distances[first], distances[last]);
    append(main, to / total, 1, distances[last], length);
    return route;
}

function neighbourDistance(stop, geometry, boundary, previous) {
    if (stop?.Longitude == null || stop?.Latitude == null) return null;
    const position = [Number(stop.Longitude), Number(stop.Latitude)];
    if (!position.every(Number.isFinite)) return null;
    const q = getStopProjection(position, geometry);
    if (previous ? q.distanceAlongLine >= boundary : q.distanceAlongLine <= boundary) return Infinity;
    return Math.sqrt(q.squaredDistance) * 111200;
}

// Historical observations break close ties. A stop unique to a branch
// remains usable on a new date, including exceptional holiday timetables.
function dayPenalty(days, serviceDay) {
    if (!days) return 0;
    if (serviceDay && days.some(d => d.date === serviceDay.date)) return -6;
    if (serviceDay && days.some(d => d.weekday === serviceDay.weekday)) return -3;
    return 3;
}

// GPS mode keeps the reported coordinates. Only match the line profile,
// using the same journey direction field as the builder's ClickHouse query.
function gpsSegmentSpeed(vehicle, entry) {
    if (vehicle.Operator !== 'VAN' || entry?.mode !== 'Bus') return null;
    const position = [vehicle.Longitude, vehicle.Latitude];
    const direction = vehicle.JourneyIdentifier?.split(':')[3];
    const day = serviceDate(vehicle.Betriebstag);
    let best = Infinity, speed = null;
    for (const geometry of snapshotGeometry(entry)) {
        if ((direction === 'H' || direction === 'R') && geometry.direction !== direction) continue;
        const projection = projectOntoGeometry(position, geometry);
        const metres = Math.sqrt(projection.squaredDistance) * 111200;
        if (metres > 35) continue;
        const score = metres + dayPenalty(geometry.days, day);
        if (score < best) {
            best = score;
            speed = geometry.speeds?.[projection.edge] ?? null;
        } else if (score === best && geometry.speeds?.[projection.edge] !== speed) {
            speed = null;
        }
    }
    return speed;
}

async function addGpsSegmentSpeeds(vehicles) {
    const snapshot = await shapes.current();
    for (const vehicle of Object.values(vehicles)) {
        if (vehicle.Produkt !== 'Bus') continue;
        vehicle.SegmentSpeedKmh = gpsSegmentSpeed(vehicle, snapshot?.routes[vehicle.Linienname]);
    }
}

const estimateGpsPosition = async (vgn, line, currentStop, nextStop, progress, product, context = {}) => {
    const normalizedLine = String(line).trim();
    if (!VALID_LINES.has(normalizedLine) && product !== 'Bus') return null;

    const currentPosition = [Number(currentStop?.Longitude), Number(currentStop?.Latitude)];
    const nextPosition = [Number(nextStop?.Longitude), Number(nextStop?.Latitude)];
    if (![...currentPosition, ...nextPosition].every(Number.isFinite)) return null;

    const geometries = await getLineGeometry(vgn, normalizedLine, product);
    if (!geometries) return null;
    const hasBranches = geometries.some(g => g.days);
    const day = hasBranches ? serviceDate(context.serviceDay) : null;
    const direction = hasBranches ? ({ 1: 'H', 2: 'R', H: 'H', R: 'R' })[context.direction] : null;
    const route = geometries
        .map((geometry) => {
            if (direction && geometry.direction && direction !== geometry.direction) return null;
            const currentProjection = getStopProjection(currentPosition, geometry);
            const nextProjection = getStopProjection(nextPosition, geometry);
            if (!currentProjection || !nextProjection) return null;
            // GPS routes are ordered in the observed direction. Never pin a
            // trip on an uncovered branch to an unrelated fragment.
            if (geometry.direction && nextProjection.distanceAlongLine <= currentProjection.distanceAlongLine) return null;
            const startError = Math.sqrt(currentProjection.squaredDistance) * 111200;
            const endError = Math.sqrt(nextProjection.squaredDistance) * 111200;
            let score = Math.hypot(startError, endError);
            let tolerance = 180;
            if (hasBranches) {
                const previous = neighbourDistance(context.previous, geometry, currentProjection.distanceAlongLine, true);
                const following = neighbourDistance(context.following, geometry, nextProjection.distanceAlongLine, false);
                // Station centroids can be offset from the actual platform
                // (Neunhof). Require two other stops in the correct order.
                if (Math.min(startError, endError) <= 45
                    && Math.min(previous ?? Infinity, following ?? Infinity) <= 45) tolerance = 225;
                score += Math.min(20, (previous ?? 0) / 4) + Math.min(20, (following ?? 0) / 4)
                    + dayPenalty(geometry.days, day);
            }
            if (geometry.direction && Math.max(startError, endError) > tolerance) return null;
            return {
                geometry,
                currentProjection,
                nextProjection,
                score,
            };
        })
        .filter(Boolean)
        .sort((first, second) => Number(Boolean(second.geometry.direction)) - Number(Boolean(first.geometry.direction))
            || first.score - second.score)[0];
    if (!route) return null;

    const normalizedProgress = Math.max(0, Math.min(1, Number(progress) || 0));
    const estimatedDistance = travelDistance(route.geometry, route.currentProjection.distanceAlongLine,
        route.nextProjection.distanceAlongLine, normalizedProgress);

    return pointAtDistance(route.geometry, estimatedDistance);
};

module.exports = {
    VALID_LINES,
    addGpsSegmentSpeeds,
    calculateTripProgress,
    estimateGpsPosition,
    prepareGeometry,
    travelDistance,
};
