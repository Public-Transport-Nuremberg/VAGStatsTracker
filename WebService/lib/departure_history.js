const Joi = require('joi');
const { PRODUCT_NAMES } = require('./clickhouse/departure_history');

const DAY = 24 * 60 * 60 * 1000;
const MAX_DAYS = 31;
const berlinOffset = new Intl.DateTimeFormat('en', { timeZone: 'Europe/Berlin', timeZoneName: 'longOffset' });
const departureDate = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin' });
const departureTime = new Intl.DateTimeFormat('de-DE', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit' });

const options = {
    VGNKennung: Joi.number().integer().min(1).max(32767),
    VAGKennung: Joi.string().trim().max(64),
    Product: Joi.string().trim().max(64),
    Line: Joi.string().trim().max(16),
    TimeSpan: Joi.number().integer().min(1).max(1440),
    TimeDelay: Joi.number().integer().min(0).max(1440),
    From: Joi.string().max(40),
    To: Joi.string().max(40),
};

const stationSchema = Joi.object(options).xor('VGNKennung', 'VAGKennung')
    .and('From', 'To').without('From', ['TimeSpan', 'TimeDelay']);
const departuresSchema = stationSchema.append({
    Sort: Joi.string().valid('scheduled', 'actual').default('scheduled'),
    LimitCount: Joi.number().integer().min(1).max(100).default(30),
    Offset: Joi.number().integer().min(0).max(1000000).default(0),
});

const httpError = (status, message) => Object.assign(new Error(message), { status });
const queryKeys = new Map([...Object.keys(options), 'LimitCount', 'Offset', 'Sort'].map(key => [key.toLowerCase(), key]));

const parseBoundary = (input) => {
    const date = input.slice(0, 10);
    const utcMidnight = Date.parse(`${date}T00:00:00Z`);
    if (!Number.isFinite(utcMidnight) || new Date(utcMidnight).toISOString().slice(0, 10) !== date) return NaN;
    if (input === date) {
        // Berlin changes its UTC offset after local midnight, including on transition days.
        const offset = berlinOffset.formatToParts(utcMidnight).find(part => part.type === 'timeZoneName').value.slice(3);
        return Date.parse(`${date}T00:00:00${offset}`);
    }
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(input)) return NaN;
    return Date.parse(input);
};

const getOptions = (query, list = false, pathOptions = {}) => {
    const normalized = Object.fromEntries(Object.entries(query).map(([key, value]) => [
        queryKeys.get(key.toLowerCase()) ?? key, value,
    ]));
    const schema = list ? departuresSchema : stationSchema;
    const { error, value } = schema.validate({ ...normalized, ...pathOptions });
    if (error) throw error;

    const now = Date.now();
    const requestedTo = value.To ? parseBoundary(value.To) : now - (value.TimeDelay ?? 0) * 60000;
    const from = value.From ? parseBoundary(value.From) : requestedTo - (value.TimeSpan ?? 1440) * 60000;
    const to = Math.min(requestedTo, now);
    if (!Number.isFinite(to) || !Number.isFinite(from) || from < DAY || from >= to) {
        throw httpError(400, 'From and To must define a valid interval in the past.');
    }
    // A window of 31 Berlin calendar days can include the 25-hour autumn day.
    if (requestedTo - from > MAX_DAYS * DAY + 3600000) {
        throw httpError(400, 'The interval may cover up to 31 days.');
    }

    const products = value.Product?.split(',').map(name => PRODUCT_NAMES.slice(1)
        .find(product => product.toLowerCase() === name.trim().toLowerCase())) ?? [];
    if (products.includes(undefined)) throw httpError(400, 'Unknown Product. Use Bus, UBahn, Tram, SBahn or RBahn.');

    return {
        vgnId: value.VGNKennung, vagId: value.VAGKennung, products, line: value.Line,
        now, from, to, limit: value.LimitCount, offset: value.Offset, sort: value.Sort,
    };
};

const stationIdentifiers = (station) => String(station.VAGKennung ?? '').split(',').map(id => id.trim()).filter(Boolean);

const resolveStation = (store, options) => {
    const station = options.vgnId ? store.get(options.vgnId) : store.filterByQuery({}).find(candidate =>
        stationIdentifiers(candidate).some(id => id.toUpperCase() === options.vagId.toUpperCase()));
    if (!station?.VGNKennung) throw httpError(404, 'No station found.');
    return station;
};

const timestamp = (epoch) => epoch == null ? null : new Date(epoch * 1000).toISOString();
const recordedTime = (scheduled, delay) => scheduled == null || delay == null ? null : timestamp(scheduled + delay);

const formatDeparture = (row, station) => {
    const cancelled = Boolean(row.cancelled);
    const actual = cancelled ? null : recordedTime(row.scheduled, row.delay);
    const [vagId, otherVagId] = stationIdentifiers(station);
    const platform = row.platform ? String(row.platform) : null;
    const plannedDate = new Date(row.scheduled * 1000);
    return {
        Linienname: row.line || null,
        Haltepunkt: platform && vagId && !otherVagId ? `${vagId}:${platform}` : null,
        HaltesteigText: platform,
        Richtung: row.direction ? `Richtung${row.direction}` : null,
        Richtungstext: row.destination || null,
        AbfahrtszeitSoll: plannedDate.toISOString(),
        AbfahrtszeitIst: actual,
        AnkunftszeitSoll: timestamp(row.scheduledArrival),
        AnkunftszeitIst: cancelled ? null : recordedTime(row.scheduledArrival, row.arrivalDelay),
        Produkt: PRODUCT_NAMES[row.product] ?? 'Unknown',
        Longitude: station.Longitude ?? null,
        Latitude: station.Latitude ?? null,
        Fahrtnummer: row.trip,
        Betriebstag: row.serviceDate,
        Fahrzeugnummer: row.vehicle ? String(row.vehicle) : null,
        Besetztgrad: [null, 'Unbekannt', 'Schwachbesetzt', 'Starkbesetzt', 'Ueberfuellt'][row.occupancy] ?? null,
        Prognose: actual !== null,
        FaelltAus: cancelled,
        'Verspätung': actual === null ? null : row.delay,
        AbfahrtDate: departureDate.format(plannedDate),
        AbfahrtTime: departureTime.format(plannedDate),
    };
};

const getDepartureHistory = async (queries, store, query, pathOptions) => {
    const options = getOptions(query, true, pathOptions);
    const station = resolveStation(store, options);
    const rows = await queries.list({ ...options, stop: station.VGNKennung });
    const hasMore = rows.length > options.limit;
    return {
        station,
        departures: rows.slice(0, options.limit).map(row => formatDeparture(row, station)),
        metadata: {
            Version: 'VAGStatsTracker-History-v1',
            Timestamp: new Date().toISOString(),
            From: new Date(options.from).toISOString(),
            To: new Date(options.to).toISOString(),
            Offset: options.offset,
            NextOffset: hasMore ? options.offset + options.limit : null,
        },
    };
};

const getStationStatistics = async (queries, store, query) => {
    const options = getOptions(query);
    const station = resolveStation(store, options);
    const result = await queries.statistics({ ...options, stop: station.VGNKennung });
    return {
        Station: station,
        From: new Date(options.from).toISOString(),
        To: new Date(options.to).toISOString(),
        TimeZone: 'Europe/Berlin',
        ...result,
    };
};

const sendJson = (res, value) => res
    .set('Content-Type', 'application/json; charset=utf-8')
    .send(Buffer.from(JSON.stringify(value), 'utf8'));

module.exports = { getDepartureHistory, getStationStatistics, sendJson };
