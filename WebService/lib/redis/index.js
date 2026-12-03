const Redis = require('ioredis');

const TRIPS_GEO_KEY = 'TRIPS_GEO';
const TRIPS_GEO_EXPIRY_KEY = 'TRIPS_GEO_EXPIRY';
const LIVE_TRIP_INDEX_PREFIX = 'LIVE:TRIP:INDEX:';
const DEPARTURE_DISCOVERY_REQUESTS_KEY = 'SCANNER:DepartureDiscovery:REQUESTS';
const DEPARTURE_DISCOVERY_CANDIDATES_KEY = 'SCANNER:DepartureDiscovery:CANDIDATES';
const DEPARTURE_DISCOVERY_MENTIONED_KEY = 'SCANNER:DepartureDiscovery:MENTIONED';
const DEPARTURE_DISCOVERY_SCHEDULE_KEY = 'SCANNER:DepartureDiscovery:SCHEDULE';
const DEPARTURE_DISCOVERY_STATE_KEY = 'SCANNER:DepartureDiscovery:STATE';
const DEPARTURE_DISCOVERY_REQUIRED_KEY = 'SCANNER:DepartureDiscovery:REQUIRED';
const KNOWN_TRIP_STOPS_KEY = 'SCANNER:PrimaryTripStops';
const EARTH_RADIUS_METERS = 6371008.8;
const REDIS_MAX_LATITUDE = 85.05112878;
const COORDINATE_EPSILON = 0.000001;
const GEO_CLEANUP_INTERVAL_MS = 10000;
let lastGeoCleanupAt = 0;
let geoCleanupPromise = null;

const redisData = {
    port: process.env.REDIS_PORT || 6379,
    host: process.env.REDIS_HOST || "127.0.0.1",
    username: process.env.REDIS_USER || "default",
    password: process.env.REDIS_PASSWORD || "example",
    db: process.env.REDIS_DB || 0,
}

// Initialize Redis connection
const redis = new Redis(redisData);
const metricsRedis = new Redis({ ...redisData, lazyConnect: true, connectionName: 'vagstats-metrics' });

const getGpsVehicleValues = (query, now) => require('../live_gps').readGpsVehicleValues(redis, query, now);

// Function to parse Redis info output and extract relevant values
const monitorRedis = async () => {
    const info = await metricsRedis.info();
    
    const lines = info.split('\n').filter(line => line.trim() !== '');

    const relevantKeys = [
        'used_memory',
        'used_memory_peak',
        'used_memory_rss',
        'connected_clients',
        'blocked_clients',
        'instantaneous_ops_per_sec',
        'keyspace_hits',
        'keyspace_misses',
        'total_commands_processed',
        'rejected_connections',
        'expired_keys',
        'evicted_keys',
        'used_cpu_sys',
        'used_cpu_user'
    ];

    const data = {};
    let section = '';
    for (const line of lines) {
        if (line.startsWith('#')) {
            section = line.substring(1).trim();
            data[section] = {};
        } else {
            const [key, value] = line.split(':');
            const trimmedKey = key.trim();
            if(!relevantKeys.includes(trimmedKey)) continue; // If the key is not present in the relevantKeys array, skip it
            if (relevantKeys.includes(trimmedKey)) {
                data[section][trimmedKey] = value.trim();
            }
        }
    }

    return data;
};

const findMetricsKeys = async () => {
    const groups = {
        METRIC: new Set(),
        METRICLIST: new Set(),
        ERRORLIST: new Set(),
        TRIP: new Set(),
    };
    let cursor = '0';
    do {
        const reply = await metricsRedis.scan(cursor, 'MATCH', '[EMT]*:*', 'COUNT', 10000);
        if (!Array.isArray(reply) || typeof reply[0] !== 'string' || !Array.isArray(reply[1])) {
            throw new Error('Unexpected SCAN reply for Redis metrics');
        }
        const [nextCursor, keys] = reply;
        for (const key of keys) {
            const prefix = key.slice(0, key.indexOf(':'));
            if (Object.hasOwn(groups, prefix)) groups[prefix].add(key);
        }
        cursor = nextCursor;
    } while (cursor !== '0');

    return {
        metricKeys: [...groups.METRIC],
        metricListKeys: [...groups.METRICLIST],
        errorListKeys: [...groups.ERRORLIST],
        tripCount: groups.TRIP.size,
    };
};

const getMetricValues = async (keys) => {
    if (keys.length === 0) return {};
    const values = await metricsRedis.mget(keys);
    if (!Array.isArray(values) || values.length !== keys.length) {
        throw new Error('Unexpected MGET reply for Redis metrics');
    }
    const metrics = {};

    for (const [index, rawValue] of values.entries()) {
        if (rawValue === null) continue;

        const key = keys[index];
        const value = Number(rawValue);
        if (typeof rawValue !== 'string' || rawValue.trim() === '' || !Number.isFinite(value)) {
            console.warn('[Metrics] Skipping Redis key with a non-numeric value:', key);
            continue;
        }

        metrics[key.slice('METRIC:'.length)] = value;
    }

    return metrics;
};

const findAllErrorIDKeys = async () => {
    const keys = await redis.keys('ERRORID:*');
    return keys;
}

const findAllTripKeys = async () => {
    const keys = await redis.keys('TRIP:*');
    return keys;
}

const getDepartureDiscoveryDiagnostics = async () => {
    const [requestEntries, candidateIds, mentionedIds, knownIds, requiredIds, scheduleEntries, rawState] = await Promise.all([
        redis.hgetall(DEPARTURE_DISCOVERY_REQUESTS_KEY),
        redis.smembers(DEPARTURE_DISCOVERY_CANDIDATES_KEY),
        redis.smembers(DEPARTURE_DISCOVERY_MENTIONED_KEY),
        redis.smembers(KNOWN_TRIP_STOPS_KEY),
        redis.smembers(DEPARTURE_DISCOVERY_REQUIRED_KEY),
        redis.zrange(DEPARTURE_DISCOVERY_SCHEDULE_KEY, 0, -1, 'WITHSCORES'),
        redis.get(DEPARTURE_DISCOVERY_STATE_KEY),
    ]);

    const requests = {};
    for (const [stopId, value] of Object.entries(requestEntries)) {
        try { requests[stopId] = JSON.parse(value); } catch { requests[stopId] = { state: 'invalid' }; }
    }

    const schedule = {};
    for (let index = 0; index < scheduleEntries.length; index += 2) {
        schedule[scheduleEntries[index]] = Number(scheduleEntries[index + 1]);
    }

    let state = {};
    try { state = rawState ? JSON.parse(rawState) : {}; } catch { state = { invalid: true }; }

    return {
        requests,
        schedule,
        candidates: new Set(candidateIds),
        mentioned: new Set(mentionedIds),
        known: new Set(knownIds),
        required: new Set(requiredIds),
        state,
    };
};

const getValuesFromKeys = async (keyName, keys) => {
    if(keys.length === 0) return {};
    const values = await redis.mget(keys); // Fetch the values for the given keys
    // Combine keys and values into an object
    const result = keys.reduce((obj, key, index) => {
        if (values[index] !== null) {
            obj[key.replace(keyName, "")] = JSON.parse(values[index]); // Assign each value to its corresponding key
        }
        return obj;
    }, {});
    return result;
}

const cleanupExpiredTripLocations = async () => {
    const now = Date.now();
    if (geoCleanupPromise) return geoCleanupPromise;
    if (now - lastGeoCleanupAt < GEO_CLEANUP_INTERVAL_MS) return;

    lastGeoCleanupAt = now;
    // Select and remove in one atomic operation so a concurrent refresh stays indexed.
    geoCleanupPromise = redis.eval(`
        local expired = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
        for _, member in ipairs(expired) do
            redis.call('ZREM', KEYS[1], member)
            redis.call('ZREM', KEYS[2], member)
        end
        return #expired
    `, 2, TRIPS_GEO_KEY, TRIPS_GEO_EXPIRY_KEY, now, 1000);

    try {
        await geoCleanupPromise;
    } finally {
        geoCleanupPromise = null;
    }
};

const removeStaleTripLocations = async (tripIds) => {
    if (tripIds.length === 0) return;
    await redis.eval(`
        local removed = 0
        for _, member in ipairs(ARGV) do
            if redis.call('EXISTS', 'TRIP:' .. member) == 0 then
                redis.call('ZREM', KEYS[1], member)
                redis.call('ZREM', KEYS[2], member)
                removed = removed + 1
            end
        end
        return removed
    `, 2, TRIPS_GEO_KEY, TRIPS_GEO_EXPIRY_KEY, ...tripIds);
};

const getTripValuesByIds = async (tripIds) => {
    if (tripIds.length === 0) return {};

    const keys = tripIds.map((tripId) => `TRIP:${tripId}`);
    const values = await redis.mget(keys);
    const staleTripIds = [];
    const result = {};

    values.forEach((value, index) => {
        if (value === null) {
            staleTripIds.push(tripIds[index]);
            return;
        }
        result[tripIds[index]] = JSON.parse(value);
    });

    await removeStaleTripLocations(staleTripIds);
    return result;
};

const getLiveTripIndexKey = (line, direction, nextStop) => [line, direction, nextStop]
    .map((value) => encodeURIComponent(String(value)))
    .join(':')
    .replace(/^/, LIVE_TRIP_INDEX_PREFIX);

const getTripNumbersByLineDirectionAndNextStop = async (line, direction, nextStop) => {
    const indexKey = getLiveTripIndexKey(line, direction, nextStop);
    const now = Date.now();

    // The score is the trip-key expiry time. This keeps expired members out of
    // the result even though Redis cannot expire individual sorted-set members.
    await redis.zremrangebyscore(indexKey, '-inf', now);
    const tripIds = await redis.zrangebyscore(indexKey, now, '+inf');
    if (tripIds.length === 0) return [];

    const values = await redis.mget(tripIds.map((tripId) => `TRIP:${tripId}`));
    const staleTripIds = [];
    const matchingTripIds = [];

    values.forEach((value, index) => {
        if (value === null) {
            staleTripIds.push(tripIds[index]);
            return;
        }

        try {
            const trip = JSON.parse(value);
            const isMatching = String(trip.Linienname) === String(line)
                && String(trip.Richtung) === String(direction)
                && String(trip.nextVGNKennung) === String(nextStop);

            if (isMatching) {
                matchingTripIds.push(tripIds[index]);
            } else {
                staleTripIds.push(tripIds[index]);
            }
        } catch {
            staleTripIds.push(tripIds[index]);
        }
    });

    if (staleTripIds.length > 0) {
        await redis.zrem(indexKey, ...staleTripIds);
    }

    return matchingTripIds;
};

const getIndexedTripValues = async () => {
    await cleanupExpiredTripLocations();
    return getTripValuesByIds(await redis.zrange(TRIPS_GEO_KEY, 0, -1));
};

const updateTripLocations = async (locations) => {
    const validLocations = locations.filter(({ tripId, latitude, longitude }) => tripId !== undefined
        && tripId !== null
        && Number.isFinite(Number(latitude))
        && Number.isFinite(Number(longitude))
        && Number(latitude) >= -REDIS_MAX_LATITUDE
        && Number(latitude) <= REDIS_MAX_LATITUDE
        && Number(longitude) >= -180
        && Number(longitude) <= 180);
    if (validLocations.length === 0) return 0;

    const arguments = validLocations.flatMap(({ tripId, latitude, longitude }) => [
        String(tripId),
        Number(longitude),
        Number(latitude),
    ]);

    // Only refresh entries whose trip key still exists. This prevents a worker
    // iteration racing with Redis expiry from recreating a stale GEO member.
    return redis.eval(`
        local updated = 0
        for index = 1, #ARGV, 3 do
            local member = ARGV[index]
            if redis.call('EXISTS', 'TRIP:' .. member) == 1 then
                redis.call('GEOADD', KEYS[1], ARGV[index + 1], ARGV[index + 2], member)
                updated = updated + 1
            end
        end
        return updated
    `, 1, TRIPS_GEO_KEY, ...arguments);
};

const getTripValuesInBoundingBox = async (boundingBox) => {
    await cleanupExpiredTripLocations();

    const minLatitude = Math.max(boundingBox.minLatitude, -REDIS_MAX_LATITUDE);
    const maxLatitude = Math.min(boundingBox.maxLatitude, REDIS_MAX_LATITUDE);
    if (minLatitude >= maxLatitude) return {};

    const centerLongitude = (boundingBox.minLongitude + boundingBox.maxLongitude) / 2;
    const centerLatitude = (minLatitude + maxLatitude) / 2;
    const radians = Math.PI / 180;

    // Redis GEOSEARCH takes metric dimensions. Slightly enlarge the candidate box,
    // then apply the exact WGS84 bounds below to avoid edge rounding exclusions.
    const widthMeters = Math.max(
        (boundingBox.maxLongitude - boundingBox.minLongitude) * radians
            * EARTH_RADIUS_METERS * Math.cos(centerLatitude * radians) * 1.01,
        1
    );
    const heightMeters = Math.max(
        (maxLatitude - minLatitude) * radians * EARTH_RADIUS_METERS * 1.01,
        1
    );

    const candidates = await redis.geosearch(
        TRIPS_GEO_KEY,
        'FROMLONLAT', centerLongitude, centerLatitude,
        'BYBOX', widthMeters, heightMeters, 'm',
        'WITHCOORD'
    );

    const tripIds = candidates
        .filter(([, coordinates]) => {
            const longitude = Number(coordinates[0]);
            const latitude = Number(coordinates[1]);
            return longitude >= boundingBox.minLongitude - COORDINATE_EPSILON
                && longitude <= boundingBox.maxLongitude + COORDINATE_EPSILON
                && latitude >= boundingBox.minLatitude - COORDINATE_EPSILON
                && latitude <= boundingBox.maxLatitude + COORDINATE_EPSILON;
        })
        .map(([tripId]) => tripId);

    return getTripValuesByIds(tripIds);
};

const readMetricList = async (key) => {
    let values;
    try {
        values = await metricsRedis.lrange(key, 0, -1);
    } catch (error) {
        if (!error.message.startsWith('WRONGTYPE ')) throw error;
        console.warn('[Metrics] Skipping Redis key with an unexpected data type:', key);
        return null;
    }

    if (!Array.isArray(values)) {
        const replyType = values === null ? 'null' : typeof values;
        console.warn('[Metrics] Skipping unexpected LRANGE reply for Redis key:', key, `(received ${replyType})`);
        return null;
    }

    return values;
};

const calculateRateAndAverageResponseTimeAndReset = async (keys, timeframeInSeconds) => {
    const ratesAndAverages = {};

    for (const key of keys) {
        const responses = await readMetricList(key);
        if (responses === null) continue;
        const count = responses.length;
        const rate = (count / timeframeInSeconds).toFixed(2);

        const totalResponseTime = responses.reduce((total, responseTime) => {
            return total + parseFloat(responseTime);
        }, 0);
        const averageResponseTime = count > 0 ? (totalResponseTime / count).toFixed(0) : 0;

        ratesAndAverages[key.replace("METRICLIST:", "")] = {
            rate,
            averageResponseTime
        };

        await metricsRedis.del(key);
    }

    return ratesAndAverages;
}

const countStatusCodesByKey = async (keys) => {
    const allStatusCodeCounts = {};

    for (const key of keys) {
        const statusCodes = await readMetricList(key);
        if (statusCodes === null) continue;
        const statusCodeCounts = {};

        for (const code of statusCodes) {
            if (!statusCodeCounts[code]) {
                statusCodeCounts[code] = 0;
            }
            statusCodeCounts[code]++;
        }

        allStatusCodeCounts[key.replace("ERRORLIST:", "")] = statusCodeCounts;

        await metricsRedis.del(key);
    }

    return allStatusCodeCounts;
}



module.exports = {
    readLiveMapHealth: () => require('../live_map/health').readLiveMapHealth(redis),
    getGpsVehicleValues,
    monitorRedis,
    findMetricsKeys,
    getMetricValues,
    findAllErrorIDKeys,
    findAllTripKeys,
    getDepartureDiscoveryDiagnostics,
    getValuesFromKeys,
    getIndexedTripValues,
    getTripValuesInBoundingBox,
    getTripNumbersByLineDirectionAndNextStop,
    updateTripLocations,
    calculateRateAndAverageResponseTimeAndReset,
    countStatusCodesByKey
}
