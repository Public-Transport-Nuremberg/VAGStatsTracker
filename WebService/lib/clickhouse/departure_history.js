const PRODUCT_NAMES = ['Unknown', 'Bus', 'UBahn', 'Tram', 'SBahn', 'RBahn'];
const PERCENTILES = [50, 90, 95, 99];
const ON_TIME_LIMIT = 180;

const serviceDays = `Betriebstag BETWEEN
    subtractDays(toDate(toDateTime({from:UInt32}), 'Europe/Berlin'), 1)
    AND addDays(toDate(toDateTime({to:UInt32}), 'Europe/Berlin'), 1)`;

const archivedDepartures = `
    SELECT h.Fahrtnummer AS trip, h.Betriebstag AS serviceDate, h.Produkt AS product,
           h.Haltepunkt AS platform, h.Richtungstext AS destination,
           toUnixTimestamp(h.AbfahrtszeitSoll) AS scheduled,
           toUnixTimestamp(h.AnkunftszeitSoll) AS scheduledArrival,
           h."AbfahrtszeitVerspätung" AS delay, h."AnkunftszeitVerspätung" AS arrivalDelay,
           f.Linienname AS line, f.Fahrzeugnummer AS vehicle,
           f.Besetzungsgrad AS occupancy, f.Richtung AS direction, f.FaelltAus AS cancelled
    FROM (
        SELECT * FROM fahrten_halte FINAL
        WHERE VGNKennung = {stop:Int16} AND ${serviceDays}
    ) AS h
    LEFT JOIN (
        SELECT Fahrtnummer, Betriebstag, Produkt, Linienname, Fahrzeugnummer, Besetzungsgrad, Richtung, FaelltAus
        FROM fahrten FINAL WHERE ${serviceDays}
    ) AS f ON h.Fahrtnummer = f.Fahrtnummer AND h.Betriebstag = f.Betriebstag AND h.Produkt = f.Produkt
    WHERE h.AbfahrtszeitSoll >= toDateTime({from:UInt32})
      AND h.AbfahrtszeitSoll < toDateTime({to:UInt32})
      AND (f.FaelltAus = 1 OR toInt64(scheduled) + coalesce(delay, 0) <= {now:UInt32})
      AND (empty({products:Array(Int8)}) OR h.Produkt IN {products:Array(Int8)})
      AND ({line:String} = '' OR lowerUTF8(f.Linienname) = lowerUTF8({line:String}))
`;

const query = async (client, options, sql, extraParams = {}) => {
    const result = await client.query({
        query: sql,
        query_params: {
            stop: options.stop,
            from: Math.ceil(options.from / 1000),
            to: Math.ceil(options.to / 1000),
            now: Math.floor(options.now / 1000),
            products: options.products.map(product => PRODUCT_NAMES.indexOf(product)),
            line: options.line || '',
            ...extraParams,
        },
        clickhouse_settings: { output_format_json_quote_64bit_integers: 0, max_execution_time: 20 },
        format: 'JSONEachRow',
    });
    return result.json();
};

const listDepartures = (client, options) => query(client, options, `
    SELECT * FROM (${archivedDepartures})
    ORDER BY toInt64(scheduled) + if({sortActual:UInt8} = 1 AND cancelled = 0, coalesce(delay, 0), 0) DESC,
             scheduled DESC, serviceDate DESC, trip DESC, product DESC
    LIMIT {limit:UInt32} OFFSET {offset:UInt32}
`, { limit: options.limit + 1, offset: options.offset, sortActual: Number(options.sort === 'actual') });

const getStatistics = async (client, options) => {
    const rows = await query(client, options, `
        SELECT grouping(product, line, hour) AS groupingMask, product, line, hour,
               count() AS total, countIf(cancelled != 0) AS cancelledCount,
               countIf(cancelled = 0 AND isNull(delay)) AS unknownDelay,
               countIf(hasDelay) AS samples,
               countIf(hasDelay AND delay < 0) AS early,
               countIf(hasDelay AND delay BETWEEN 0 AND ${ON_TIME_LIMIT}) AS onTime,
               countIf(hasDelay AND delay > ${ON_TIME_LIMIT}) AS late,
               countIf(hasDelay AND delay >= 600) AS atLeastTenMinutesLate,
               minIf(delay, hasDelay) AS minimum,
               maxIf(delay, hasDelay) AS maximum,
               avgIf(delay, hasDelay) AS average,
               quantilesExactIf(${PERCENTILES.map(p => p / 100).join(', ')})(assumeNotNull(delay), hasDelay) AS percentiles
        FROM (
            SELECT *, cancelled = 0 AND isNotNull(delay) AS hasDelay,
                   toHour(toDateTime(assumeNotNull(scheduled), 'Europe/Berlin')) AS hour
            FROM (${archivedDepartures})
        )
        GROUP BY GROUPING SETS ((), (product, line), (hour), (product, line, hour))
        ORDER BY groupingMask DESC, product, line, hour
    `);

    const onTimePercentage = (row) => row.samples ? row.onTime / row.samples * 100 : null;
    const identifyLine = (row) => ({ product: PRODUCT_NAMES[row.product] ?? 'Unknown', line: row.line || null });
    const summarize = (row) => ({
        departures: row.total,
        knownCancellations: row.cancelledCount,
        unknownDelay: row.unknownDelay,
        delaySamples: row.samples,
        early: row.early,
        onTime: row.onTime,
        late: row.late,
        atLeastTenMinutesLate: row.atLeastTenMinutesLate,
        onTimePercentage: onTimePercentage(row),
        delaySeconds: {
            min: row.samples ? row.minimum : null,
            max: row.samples ? row.maximum : null,
            mean: row.samples ? row.average : null,
            ...Object.fromEntries(PERCENTILES.map((p, index) => [`p${p}`, row.samples ? row.percentiles[index] : null])),
        },
    });

    const overall = rows.find(row => row.groupingMask === 7);
    return {
        onTimeLimitSeconds: ON_TIME_LIMIT,
        overall: summarize(overall || {
            total: 0, cancelledCount: 0, unknownDelay: 0, samples: 0,
            early: 0, onTime: 0, late: 0, atLeastTenMinutesLate: 0,
        }),
        byLine: rows.filter(row => row.groupingMask === 1).map(row => ({
            ...identifyLine(row), ...summarize(row),
        })),
        byHour: rows.filter(row => row.groupingMask === 6).map(row => ({ hour: row.hour, ...summarize(row) })),
        byLineHour: rows.filter(row => row.groupingMask === 0).map(row => ({
            ...identifyLine(row), hour: row.hour, delaySamples: row.samples, onTimePercentage: onTimePercentage(row),
        })),
    };
};

module.exports = { PRODUCT_NAMES, listDepartures, getStatistics };
