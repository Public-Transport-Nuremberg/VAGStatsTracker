const { openvgn } = require('oepnv-nuremberg');
const { StopObjectStore } = require('@lib/haltestellen_cache');
const {
    getIndexedTripValues,
    getTripValuesInBoundingBox,
    updateTripLocations,
    getGpsVehicleValues,
} = require('@lib/redis');
const { live } = require('@lib/clickhouse');
const { calculateTripProgress, estimateGpsPosition, addGpsSegmentSpeeds } = require('./estimated_gps');
const { linequerySchema } = require('./query_schema');
const { traceVgnClient } = require('@lib/api_trace');
const { recordLiveMapPositions } = require('./metrics');

const vgn = traceVgnClient(new openvgn());
let positionWorkerTimer = null;
let positionWorkerRunning = false;

const getStop = (vgnKennung) => {
    if (vgnKennung === null || vgnKennung === undefined) return {};
    try {
        return StopObjectStore.get(vgnKennung) || {};
    } catch (error) {
        process.log?.warn?.(`Failed to read stop ${vgnKennung}: ${error.message}`);
        return {};
    }
};

const getTripLivePosition = async (trip, now = Date.now()) => {
    const currentStop = getStop(trip.VGNKennung);
    const nextStop = getStop(trip.nextVGNKennung);
    const progress = calculateTripProgress(trip, now);
    const EstimatedGPS = await estimateGpsPosition(
        vgn,
        trip.Linienname,
        currentStop,
        nextStop,
        progress,
        trip.Produkt,
        {
            serviceDay: trip.Betriebstag,
            direction: trip.Richtung,
            previous: getStop(trip.routeNeighbours?.[0]),
            following: getStop(trip.routeNeighbours?.[1]),
        }
    );

    return { currentStop, nextStop, progress, EstimatedGPS };
};

const enrichTrip = async (trip, now) => {
    const { currentStop, nextStop, progress, EstimatedGPS } = await getTripLivePosition(trip, now);
    const displayPosition = EstimatedGPS || currentStop;
    const { routeNeighbours, ...publicTrip } = trip;

    return {
        ...publicTrip,
        PercentageToNextStop: progress,
        EstimatedGPS: EstimatedGPS && { Latitude: EstimatedGPS.Latitude, Longitude: EstimatedGPS.Longitude },
        ...(trip.Produkt === 'Bus' ? { SegmentSpeedKmh: EstimatedGPS?.SegmentSpeedKmh ?? null } : {}),
        Haltestellenname: currentStop.Haltestellenname,
        Produkte: currentStop.Produkte,
        Latitude: displayPosition.Latitude,
        Longitude: displayPosition.Longitude,
        StopLatitude: currentStop.Latitude,
        StopLongitude: currentStop.Longitude,
        nextHaltestellenname: nextStop.Haltestellenname,
        nextProdukte: nextStop.Produkte,
        nextLatitude: nextStop.Latitude,
        nextLongitude: nextStop.Longitude,
        FahrzeugInfo: vgn.getVehicleDataById(trip.Fahrzeugnummer),
    };
};

const getDisplayPosition = (trip) => trip.EstimatedGPS || {
    Latitude: trip.StopLatitude,
    Longitude: trip.StopLongitude,
};

const isInsideBoundingBox = (trip, boundingBox) => {
    if (!boundingBox) return true;
    const position = getDisplayPosition(trip);
    const latitude = Number(position?.Latitude);
    const longitude = Number(position?.Longitude);
    return Number.isFinite(latitude)
        && Number.isFinite(longitude)
        && longitude >= boundingBox.minLongitude
        && longitude <= boundingBox.maxLongitude
        && latitude >= boundingBox.minLatitude
        && latitude <= boundingBox.maxLatitude;
};

const refreshLiveTripLocations = async () => {
    if (positionWorkerRunning) return 0;
    positionWorkerRunning = true;
    const startedAt = Date.now();

    try {
        const trips = await getIndexedTripValues();
        const now = Date.now();
        const locations = await Promise.all(Object.entries(trips).map(async ([tripId, trip]) => {
            const { currentStop, EstimatedGPS } = await getTripLivePosition(trip, now);
            const position = EstimatedGPS || currentStop;
            return {
                tripId,
                product: trip.Produkt,
                estimatedGps: Boolean(EstimatedGPS),
                latitude: position?.Latitude,
                longitude: position?.Longitude,
            };
        }));
        const positionsUpdated = await updateTripLocations(locations);
        const refreshedAt = Date.now();
        recordLiveMapPositions(locations, positionsUpdated, refreshedAt, refreshedAt - startedAt);
        return positionsUpdated;
    } finally {
        positionWorkerRunning = false;
    }
};

const startLiveMapPositionWorker = () => {
    if (positionWorkerTimer) return;

    const configuredInterval = Number(process.env.LIVE_MAP_POSITION_INTERVAL_MS);
    const interval = Number.isFinite(configuredInterval) && configuredInterval > 0
        ? configuredInterval
        : 1000;
    const refresh = () => {
        void refreshLiveTripLocations().catch((error) => {
            process.log?.error?.(`Failed to refresh live trip positions: ${error.stack || error}`);
            if (process.env.SENTRY_DSN) process.sentry?.captureException(error);
        });
    };

    refresh();
    positionWorkerTimer = setInterval(refresh, interval);
    positionWorkerTimer.unref?.();
};

const getLiveMapPayload = async (query = {}, options = {}) => {
    const values = options.validated ? query : await linequerySchema.validateAsync(query);
    if (values.source === 'gps') {
        const vehicles = await getGpsVehicleValues(values);
        await addGpsSegmentSpeeds(vehicles);
        return { ...vehicles, __meta: { source: 'gps' } };
    }
    const lineFilter = values.Linie ? new Set(values.Linie.split(',')) : null;
    const allTripValues = values.boundingBox
        ? await getTripValuesInBoundingBox(values.boundingBox)
        : await getIndexedTripValues();
    const payload = {};
    const now = Date.now();

    const enrichedTrips = await Promise.all(Object.entries(allTripValues).map(async ([key, trip]) => {
        if (!trip || trip.VGNKennung === 0) return null;
        if (lineFilter && !lineFilter.has(trip.Linienname)) return null;

        const enrichedTrip = await enrichTrip(trip, now);
        if (!isInsideBoundingBox(enrichedTrip, values.boundingBox)) return null;
        return [key, enrichedTrip];
    }));

    for (const entry of enrichedTrips) {
        if (entry) payload[entry[0]] = entry[1];
    }

    payload.__meta = {
        cancelledToday: await live.getCancelledTripsToday(),
    };

    return payload;
};

module.exports = {
    calculateTripProgress,
    getLiveMapPayload,
    linequerySchema,
    refreshLiveTripLocations,
    startLiveMapPositionWorker,
};
