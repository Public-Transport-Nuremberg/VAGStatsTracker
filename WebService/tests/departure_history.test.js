const assert = require('node:assert/strict');
const test = require('node:test');
const { createClient } = require('@clickhouse/client');
const { getDepartureHistory, getStationStatistics } = require('../lib/departure_history');
const { listDepartures, getStatistics } = require('../lib/clickhouse/departure_history');
const { up } = require('../../migration/migrations/001_create_base_tables');

const station = { VGNKennung: 704, VAGKennung: 'PL,PLAE', Haltestellenname: 'Plärrer' };
const store = {
    get: id => id === station.VGNKennung ? station : undefined,
    filterByQuery: () => [station],
};

test('historical queries resolve exact VAG IDs and Berlin days across DST', async () => {
    const queries = {
        statistics: async (options) => {
            assert.equal(options.stop, 704);
            assert.equal(options.to - options.from, 23 * 60 * 60 * 1000);
            assert.deepEqual(options.products, ['Bus', 'Tram']);
            return {};
        },
    };
    const query = { vagkennung: 'pl', from: '2025-03-30', to: '2025-03-31', product: 'bus,tram' };
    const result = await getStationStatistics(queries, store, query);
    assert.equal(result.From, '2025-03-29T23:00:00.000Z');
    assert.equal(result.To, '2025-03-30T22:00:00.000Z');
    await assert.rejects(getStationStatistics(queries, store, { ...query, vagkennung: 'P' }), { status: 404 });
    await assert.rejects(getStationStatistics(queries, store, { ...query, from: '2025-02-30' }), { status: 400 });
    await assert.rejects(getStationStatistics(queries, store, { ...query, to: '2035-01-01' }), { status: 400 });
});

test('historical departures use backwards relative windows and retain unknown actual times', async () => {
    const queries = {
        list: async (options) => {
            assert.equal(options.now - options.to, 10 * 60000);
            assert.equal(options.to - options.from, 30 * 60000);
            const scheduled = Math.floor(options.from / 1000);
            return [
                { scheduled, delay: null, product: 3, trip: 1, line: '6', direction: 1, platform: 11 },
                { scheduled, delay: 42, product: 3, trip: 2 },
            ];
        },
    };
    const result = await getDepartureHistory(queries, store, {
        VGNKennung: 704, TimeDelay: 10, TimeSpan: 30, LimitCount: 1,
    });
    assert.equal(result.metadata.NextOffset, 1);
    assert.equal(result.departures.length, 1);
    assert.equal(result.departures[0].AbfahrtszeitIst, null);
    assert.equal(result.departures[0].Produkt, 'Tram');
    assert.equal(result.departures[0].Richtung, 'Richtung1');
    assert.equal(result.departures[0].HaltesteigText, '11');
});

test('ClickHouse deduplicates archived stops, keeps overnight trips and excludes future departures',
    { skip: !process.env.VAG_HISTORY_TEST_CLICKHOUSE }, async () => {
        const url = process.env.VAG_HISTORY_TEST_CLICKHOUSE;
        const database = `history_test_${process.pid}_${Date.now()}`;
        const admin = createClient({ url });
        const client = createClient({ url, database });
        try {
            await admin.command({ query: `CREATE DATABASE ${database}` });
            await up({ exec: options => client.command(options) });
            const trip = (id, line = '6', cancelled = 0) => ({
                Fahrtnummer: id, Linienname: line, Produkt: 3, FaelltAus: cancelled, Betriebstag: '2025-01-01',
            });
            await client.insert({ table: 'fahrten', format: 'JSONEachRow',
                values: [trip(1), trip(2), trip(3), trip(4, '6', 1), trip(5), trip(6), trip(7, '5')] });
            const halt = (id, time, delay, updated = '02:00:00') => ({
                Fahrtnummer: id, Produkt: 3, VGNKennung: 704, Betriebstag: '2025-01-01',
                AbfahrtszeitSoll: time ? `2025-01-02 ${time}` : null, 'AbfahrtszeitVerspätung': delay,
                _updated_at: `2025-01-02 ${updated}`,
            });
            await client.insert({ table: 'fahrten_halte', format: 'JSONEachRow', values: [
                halt(1, '00:05:00', 60, '01:00:00'), halt(1, '00:05:00', -15),
                halt(2, '00:10:00', 600), halt(3, '00:15:00', null),
                halt(4, '00:20:00', 5000), halt(5, '00:25:00', 3600),
                halt(6, null, 0), halt(7, '00:30:00', 180),
                halt(2, '00:25:00', 5, '01:00:00'),
            ] });

            const options = {
                stop: 704, from: Date.parse('2025-01-01T23:00:00Z'), to: Date.parse('2025-01-02T01:00:00Z'),
                now: Date.parse('2025-01-02T01:00:00Z'), limit: 3, offset: 0, products: ['Tram'], line: '6',
            };
            const departures = await listDepartures(client, options);
            assert.deepEqual(departures.map(row => row.trip), [4, 3, 2, 1]);
            assert.equal(departures.at(-1).delay, -15);
            const actualOrder = await listDepartures(client, { ...options, sort: 'actual' });
            assert.deepEqual(actualOrder.map(row => row.trip), [4, 2, 3, 1]);
            const { overall, byLine, byHour, byLineHour } = await getStatistics(client, options);
            assert.equal(overall.departures, 4);
            assert.equal(overall.knownCancellations, 1);
            assert.equal(overall.unknownDelay, 1);
            assert.equal(overall.delaySamples, 2);
            assert.equal(overall.early, 1);
            assert.equal(overall.atLeastTenMinutesLate, 1);
            assert.equal(overall.delaySeconds.p99, 600);
            assert.equal(byLine[0].line, '6');
            assert.equal(byHour[0].hour, 1);
            assert.deepEqual(byLineHour, [{ line: '6', product: 'Tram', hour: 1, delaySamples: 2, onTimePercentage: 0 }]);
            const unfiltered = await getStatistics(client, { ...options, products: [], line: '' });
            assert.equal(unfiltered.overall.onTime, 1);
            const empty = await getStatistics(client, { ...options, stop: 705 });
            assert.equal(empty.overall.departures, 0);
            assert.equal(empty.overall.delaySeconds.p99, null);
            assert.deepEqual(empty.byHour, []);
        } finally {
            await client.close();
            await admin.command({ query: `DROP DATABASE IF EXISTS ${database}` });
            await admin.close();
        }
    });
