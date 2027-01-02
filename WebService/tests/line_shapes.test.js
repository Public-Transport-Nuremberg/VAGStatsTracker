const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const start = [11, 49.45];
const end = [11.01, 49.45];
const metro = [start, end];
test('a bus missing from VAG falls back quietly until the first GPS snapshot is ready', async t => {
    const shapes = require('../lib/line_shapes');
    const { estimateGpsPosition } = require('../lib/live_map/estimated_gps');
    let snapshot;
    t.mock.method(shapes, 'current', async () => snapshot);
    const previousLog = process.log;
    t.after(() => { process.log = previousLog; });
    const warnings = [];
    process.log = { warn: message => warnings.push(message) };
    const vgn = { geoLines: t.mock.fn(async line => line === 'N55'
        ? { code: 404, message: 'Line not found' } : { code: 503 }) };
    const estimate = line => estimateGpsPosition(vgn, line,
        { Longitude: start[0], Latitude: start[1] }, { Longitude: end[0], Latitude: end[1] }, 0.5, 'Bus');
    assert.equal(await estimate('N55'), null);
    assert.equal(await estimate('N55'), null);
    assert.deepEqual(warnings, []);
    snapshot = { routes: { N55: { mode: 'Bus', parts: [{ direction: 'H', points: metro }] } } };
    assert.ok(Math.abs((await estimate('N55')).Longitude - 11.005) < 0.00001);
    assert.equal(vgn.geoLines.mock.callCount(), 1);
    assert.equal(await estimate('N61'), null);
    assert.match(warnings[0], /N61: 503/);
});

test('live travel profile rescales a 71 second leg and pauses at a signal', () => {
    const { travelDistance } = require('../lib/live_map/estimated_gps');
    // 200 m at 30 km/h, wait 11 s, 500 m at 50 km/h. Only the inner leg is used.
    const geometry = { cumulativeDistances: [0, 1000],
        curve: [[0, 0], [0.1, 10], [0.3, 34], [0.3, 45], [0.8, 81], [1, 105]] };
    const at = seconds => travelDistance(geometry, 100, 800, seconds / 71);
    for (const [seconds, metres] of [[0, 100], [12, 200], [24, 300], [32, 300], [53, 550], [71, 800]]) {
        assert.ok(Math.abs(at(seconds) - metres) < 0.001);
    }
    assert.equal(travelDistance({}, 100, 800, 0.5), 450);
});
async function publish(directory, generation, offset) {
    const folder = path.join(directory, generation);
    await fs.mkdir(folder);
    const routes = [
        { direction: 'R', points: [end, [11.005, 49.449], start] },
        { direction: 'H', points: [start, [11.005, 49.45 + offset], end] },
    ];
    await fs.writeFile(path.join(folder, 'routes.json'), JSON.stringify({
        7: { mode: 'Tram', parts: routes },
        35: { mode: 'Bus', parts: routes },
        U2: { mode: 'UBahn', parts: [{ direction: null, points: metro }] },
    }));
    const profile = {
        sections: [{ from: 0, to: 1, metres: 100, seconds: 15, fitted: 24,
            speed: { p99: 70, median: 26 }, limit: 30, trips: 40, local_trips: 8 }],
        signals: [{ vertex: 1, expected_seconds: 4, wait: { median: 18 }, passes: 21, node: 123 }],
        curve: [[0,0],[1,45]],
    };
    await fs.writeFile(path.join(folder, '35.json'), JSON.stringify({
        routes: routes.map((r, i) => ({ ...r, profile, ...(i ? { variant_days: [20261228, 20261229, 20261230] } : {}) })), directions: {}, original: [],
        comparison: { all: { off_route: 0.1, reduction: 0.2 } },
    }));
    await fs.writeFile(path.join(directory, 'current.json'), JSON.stringify({ generation, days: 7, asOf: 123 }));
    return routes;
}

test('live estimates prefer forward GPS and discard cached stop projections after publication', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'line-estimates-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    process.env.LINE_SHAPE_DIR = directory;
    delete require.cache[require.resolve('../lib/line_shapes')];
    delete require.cache[require.resolve('../lib/live_map/estimated_gps')];
    const { estimateGpsPosition } = require('../lib/live_map/estimated_gps');
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    const a = { Longitude: start[0], Latitude: start[1] };
    const b = { Longitude: end[0], Latitude: end[1] };
    const estimate = (from, to) => estimateGpsPosition({}, '35', from, to, 0.5, 'Bus');
    await publish(directory, '1700000000000', 0.001);
    assert.ok(Math.abs((await estimate(a, b)).Latitude - 49.451) < 0.00001);
    assert.ok(Math.abs((await estimate(b, a)).Latitude - 49.449) < 0.00001);
    assert.ok(Math.abs((await estimateGpsPosition({}, '7', a, b, 0.5, 'Tram')).Latitude - 49.451) < 0.00001);
    assert.ok(Math.abs((await estimateGpsPosition({}, '7', b, a, 0.5, 'Tram')).Latitude - 49.449) < 0.00001);
    assert.equal(await estimate(a, { ...b, Latitude: 49.7 }), null);
    await publish(directory, '1700000100000', 0.003);
    time += 61000;
    assert.ok(Math.abs((await estimate(a, b)).Latitude - 49.453) < 0.00001);
    await fs.writeFile(path.join(directory, 'current.json'), 'broken');
    time += 61000;
    assert.ok(Math.abs((await estimate(a, b)).Latitude - 49.453) < 0.00001);
});

test('live bus interpolation crosses directed junctions and uses the trip service day', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'line-branches-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const generation = '1700000000001';
    const folder = path.join(directory, generation);
    await fs.mkdir(folder);
    const pt = (x, y = 0) => [11 + x / 100, 49.45 + y / 100];
    const stop = ([Longitude, Latitude]) => ({ Longitude, Latitude });
    const monday = [20261228, 20261229];
    const main = { direction: 'H', points: [pt(0), pt(1), pt(2), pt(3)], curve: [[0, 0], [1, 90]] };
    const detour = {
        direction: 'H', variant_days: monday,
        points: [pt(1), pt(1, 1), pt(2, 1), pt(2)],
        curve: [[0, 0], [0.5, 40], [0.5, 60], [1, 100]],
    };
    const suffix = { direction: 'H', variant_days: monday, points: [pt(3), pt(4)], curve: [[0, 0], [1, 10]] };
    const prefix = { direction: 'R', variant_days: monday, points: [pt(4), pt(3)], curve: [[0, 0], [1, 10]] };
    const reverse = { ...main, direction: 'R', points: main.points.toReversed() };
    const bus = (...parts) => ({ mode: 'Bus', parts });
    await fs.writeFile(path.join(folder, 'routes.json'), JSON.stringify({
        31: bus(main, suffix, reverse, prefix),
        69: bus(main, detour),
        40: bus(main, { ...suffix, points: [pt(1.5, 0.0005), pt(1.5, 1)] }),
        41: bus(main, { ...suffix, points: [pt(1.5, 0.3), pt(1.5, 1)] }),
        42: bus(main, { ...suffix, direction: 'R' }),
    }));
    await fs.writeFile(path.join(directory, 'current.json'), JSON.stringify({ generation }));
    const previousDirectory = process.env.LINE_SHAPE_DIR;
    process.env.LINE_SHAPE_DIR = directory;
    const modules = ['../lib/line_shapes', '../lib/live_map/estimated_gps'].map(m => require.resolve(m));
    for (const id of modules) delete require.cache[id];
    t.after(() => {
        if (previousDirectory === undefined) delete process.env.LINE_SHAPE_DIR;
        else process.env.LINE_SHAPE_DIR = previousDirectory;
        for (const id of modules) delete require.cache[id];
    });
    const { estimateGpsPosition } = require('../lib/live_map/estimated_gps');
    const estimate = (line, a, b, progress, context) =>
        estimateGpsPosition({}, line, stop(a), stop(b), progress, 'Bus', context);
    const near = (value, [lon, lat]) => {
        assert.ok(value && Math.abs(value.Longitude - lon) < 0.00001
            && Math.abs(value.Latitude - lat) < 0.00001, JSON.stringify(value));
    };

    // 30 seconds main + 10 seconds branch, in either order. The service
    // day cannot veto a stop which unambiguously lies on the extension.
    near(await estimate(31, pt(2), pt(4), 0.75, { serviceDay: '2026-12-31' }), pt(3));
    near(await estimate(31, pt(4), pt(2), 0.25, { direction: 'R' }), pt(3));
    near(await estimate(31, pt(4), pt(2), 0.25, { direction: '2' }), pt(3));
    near(await estimate(31, pt(2), pt(4), 0.875), pt(3.5));
    near(await estimate(31, pt(3.25), pt(3.75), 0.5), pt(3.5));
    assert.equal(await estimate(31, pt(4), pt(2), 0.25, { direction: 'H' }), null);
    assert.equal(await estimate(31, pt(4), pt(2), 0.25, { direction: 1 }), null);

    // Both stops are on shared road. Use the actual service day, then a
    // matching weekday in a later week. Preserve the 20 s signal hold.
    for (const serviceDay of ['28.12.2026', 20261228, '2027-01-04']) {
        for (const seconds of [72, 88]) {
            near(await estimate(69, pt(0), pt(3), seconds / 160, { serviceDay }), pt(1.5, 1));
        }
    }
    near(await estimate(69, pt(0), pt(3), 145 / 160, { serviceDay: '2026-12-29' }), pt(2.5));
    for (const serviceDay of ['2026-12-31', undefined, 'invalid']) {
        near(await estimate(69, pt(0), pt(3), 0.5, { serviceDay }), pt(1.5));
    }
    near(await estimate(69, pt(0), pt(1, 1), 1, { serviceDay: '2026-12-31' }), pt(1, 1));
    near(await estimate(69, pt(2, 1), pt(3), 0, { serviceDay: '2026-12-31' }), pt(2, 1));
    // At a shared junction the outgoing stop determines which time
    // profile applies, even when both services ran on the same day.
    const dated = { serviceDay: '2026-12-28' };
    // Joining a branch must not rescale its original speed to the live leg duration.
    assert.equal((await estimate(69, pt(0), pt(3), 0.1, dated)).SegmentSpeedKmh, 86.8);
    assert.equal((await estimate(69, pt(0), pt(3), 0.3, dated)).SegmentSpeedKmh, 132.6);
    assert.equal((await estimate(69, pt(0), pt(3), 0.9, dated)).SegmentSpeedKmh, 86.8);
    near(await estimate(69, pt(0), pt(1.01), 1, { ...dated, following: stop(pt(1, 1)) }), pt(1));
    near(await estimate(69, pt(0), pt(1.01), 1, { ...dated, following: stop(pt(1.5)) }), pt(1.01));
    // Offset station centroid near a junction. Never loosen the limit
    // based solely on a service date or a neighbour in reverse order.
    const offset = pt(3, 0.18);
    assert.equal(await estimate(31, pt(2), offset, 1, { ...dated, direction: 'H' }), null);
    assert.equal(await estimate(31, pt(2), offset, 1, { direction: 'H', following: stop(pt(1)) }), null);
    near(await estimate(31, pt(2), offset, 1, { following: stop(pt(4)) }), pt(3));
    near(await estimate(31, offset, pt(4), 0, { previous: stop(pt(2)) }), pt(3));
    // Join along an edge within the builder tolerance. No shortcuts at
    // disconnected fragments or between opposing travel directions.
    near(await estimate(40, pt(0), pt(1.5, 1), 45 / 55), pt(1.5));
    assert.equal(await estimate(41, pt(0), pt(1.5, 1), 0.5), null);
    assert.equal(await estimate(42, pt(0), pt(4), 0.5), null);
});

test('GPS segment estimates respect direction, distance and operator without moving markers', async t => {
    const shapes = require('../lib/line_shapes');
    const { addGpsSegmentSpeeds } = require('../lib/live_map/estimated_gps');
    const parts = [
        { direction: 'H', points: metro, curve: [[0, 0], [1, 90]] },
        { direction: 'R', points: metro.toReversed(), curve: [[0, 0], [1, 60]] },
    ];
    t.mock.method(shapes, 'current', async () => ({ routes: { 35: { mode: 'Bus', parts } } }));
    const bus = { Operator: 'VAN', Produkt: 'Bus', Linienname: '35', Longitude: 11.005, Latitude: 49.45 };
    const vehicles = [
        { ...bus, JourneyIdentifier: 'van:35:_:H:1' },
        { ...bus, JourneyIdentifier: 'van:35:_:R:1' },
        { ...bus, Latitude: 49.46 }, { ...bus, Operator: 'OVF' }, { ...bus, Linienname: '999' },
    ];
    await addGpsSegmentSpeeds(vehicles);
    assert.deepEqual(vehicles.map(v => v.SegmentSpeedKmh), [28.9, 43.4, null, null, null]);
    assert.equal(vehicles[2].Latitude, 49.46);
});

async function fixture(t,level,port,network) {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'line-routes-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const routes = await publish(directory, '1700000000000', 0.001);
    if (network) await fs.writeFile(path.join(directory, '1700000000000', 'routes.json'), JSON.stringify(network));
    const env = { ...process.env, LINE_SHAPE_DIR: directory, GPS_MAP_FIXTURE_PORT: String(port) };
    if (level == null) delete env.LOG_LEVEL;
    else env.LOG_LEVEL = level;
    const server = spawn(process.execPath, [path.join(__dirname, 'helpers/live_gps_server.js')], {
        env,
        windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => server.kill());
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.once('exit', code => reject(new Error('Fixture exited with ' + code)));
        server.stdout.on('data', chunk => { if (chunk.toString().includes('GPS browser fixture')) resolve(); });
    });
    return { origin: 'http://127.0.0.1:' + port, routes };
}

test('both live modes report the current bus segment speed, excluding signal time', async t => {
    const points = [[11.076, 49.452], [11.0775, 49.452], [11.079, 49.452]];
    // Two 108.45 m sections at 36 and 18 km/h with a 5 second wait in between.
    const curve = [[0, 0], [0.5, 10.845], [0.5, 15.845], [1, 37.535]];
    const { origin } = await fixture(t, undefined, 18770, {
        E5: { mode: 'Bus', parts: [{ direction: 'H', points, curve }] },
    });
    const map = async query => (await fetch(origin + '/api/v1/live/map' + query)).json();
    const puls = (await map(''))['fixture-puls'];
    assert.equal(puls.SegmentSpeedKmh, 18);
    assert.deepEqual(Object.keys(puls.EstimatedGPS).sort(), ['Latitude', 'Longitude']);
    const gps = Object.values(await map('?source=gps')).find(p => p.PositionSource === 'gps');
    assert.equal(gps.Longitude, 11.077);
    assert.equal(gps.SegmentSpeedKmh, 36);
    assert.doesNotMatch(JSON.stringify([puls, gps]), /curve|median|p99/);
});

test('public map includes only interpolation estimates, geolines stays geometry-only', { timeout: 20000 }, async t => {
    const { origin, routes } = await fixture(t, undefined, 18765);
    const get = path => fetch(origin + '/api/v1/geolines' + path);
    const home = await (await fetch(origin + '/')).text();
    assert.match(home, /href="\/linienverlauf" target="_blank" rel="noopener"/);
    assert.doesNotMatch(await (await fetch(origin + '/livemap')).text(), /href="\/linienverlauf"/);
    assert.equal((await fetch(origin + '/linienverlauf')).status, 200);
    const catalog = await (await get('')).json();
    assert.equal(catalog.lines.length, 3);
    assert.equal(catalog.days, 7);
    assert.ok(catalog.lines.every(line => line.days === 7));
    const all = await (await get('/all')).json();
    assert.deepEqual(all.lines, [
        { line: '7', mode: 'Tram', routes },
        { line: '35', mode: 'Bus', routes },
        { line: 'U2', mode: 'UBahn', routes: [{ direction:null, points:metro }] },
    ]);
    assert.deepEqual(await (await get('/U2')).json(), metro);
    assert.deepEqual(await (await get('/7')).json(), routes[0].points);
    assert.deepEqual(await (await get('/7?direction=H')).json(), routes[1].points);
    assert.deepEqual(await (await get('/7?direction=R')).json(), routes[0].points);
    assert.equal((await get('/7?direction=invalid')).status, 400);
    assert.deepEqual(await (await get('/35')).json(), routes.map(r => r.points));
    assert.equal((await get('/35/analysis')).status, 404);
    assert.equal((await get('/999/analysis')).status, 404);
    const map = await fetch(origin + '/linienverlauf/daten/35?speed=1&debug=1');
    assert.match(map.headers.get('cache-control'), /no-store/);
    const payload = await map.json();
    assert.deepEqual(payload.routes, routes.map((route, i) => ({ ...route, ...(i ? { variant_days: [20261228, 20261229, 20261230] } : {}), profile: {
        sections: [{ from: 0, to: 1, metres: 100, seconds: 15, fitted: 24 }],
        signals: [{ vertex: 1, expected_seconds: 4 }],
    } })));
    assert.equal(payload.comparison.all.reduction, 0.2);
    assert.doesNotMatch(JSON.stringify(payload), /speed|limit|curve|p99|median|passes|wait/);
    assert.equal((await fetch(origin + '/linienverlauf/daten/999')).status, 404);
    const html = await (await fetch(origin+'/linienverlauf?speed=1')).text();
    assert.match(html, /href="\/" aria-label="Zur Startseite"/);
    assert.match(html, /GeoJSON herunterladen/);
    assert.match(html, /Geschwindigkeit/);
    assert.match(html, /Ampeln/);
});

test('preview renders departure history and serves both archive requests', async t => {
    const { origin } = await fixture(t, '4', 18766);
    const response = await fetch(origin + '/departures/history');
    assert.equal(response.status, 200);
    assert.match(await response.text(), /id="historyFilter"/);
    const search = await fetch(origin + '/api/v1/stops/search?Haltestellenname=Fixture');
    const [stop] = await search.json();
    for (const suffix of ['', '/statistics']) {
        const url = origin + '/api/v1/departures/history' + suffix + '?VGNKennung=' + stop.VGNKennung;
        const result = await fetch(url);
        assert.equal(result.status, 200);
        assert.equal((await result.json()).Station.VGNKennung, stop.VGNKennung);
    }
});

test('GeoJSON exports speed per section without debug statistics and preserves optional whole routes', async t => {
    const { origin, routes } = await fixture(t, '3', 18767);
    const get = query => fetch(origin + '/linienverlauf/export.geojson?' + query);
    const response = await get('line=35&direction=H&speed=1');
    assert.match(response.headers.get('content-type'), /application\/geo\+json/);
    assert.match(response.headers.get('content-disposition'), /Linie-35-H.geojson/);
    const result = await response.json();
    assert.equal(result.type, 'FeatureCollection');
    assert.deepEqual(result.features, [{
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: routes[1].points.slice(0, 2) },
        properties: { line: '35', mode: 'Bus', direction: 'H', part: 1, from: 0, to: 1,
            speed_kmh: 24, speed_source: 'estimate', metres: 100, seconds: 15 },
    }]);
    const plain = await (await get('line=all&modes=Bus&speed=0')).json();
    assert.deepEqual(plain.features.map(f => f.geometry.coordinates), routes.map(r => r.points));
    const metro = await (await get('line=all&modes=UBahn&speed=1')).json();
    assert.equal(metro.features.length, 1);
    assert.equal(metro.features[0].properties.speed_kmh, null);
    assert.equal((await get('line=35&direction=X')).status, 400);
    assert.equal((await get('line=999')).status, 404);
});

test('only explicit LOG_LEVEL=3 enables detailed statistics, never the public analysis route', {timeout:30000}, async t => {
    for (const [i,level] of ['3','4','0','debug','2'].entries()) {
        await t.test('LOG_LEVEL=' + level, async sub => {
            const {origin} = await fixture(sub,level,18770+i);
            assert.equal((await fetch(origin+'/api/v1/geolines/35/analysis')).status,404);
            const response = await fetch(origin+'/linienverlauf/daten/35?speed=1&LOG_LEVEL=3');
            const payload = await response.json();
            const html = await (await fetch(origin+'/linienverlauf.html?speed=1')).text();
            assert.match(html, /Geschwindigkeit/);
            assert.match(html, /Ampeln/);
            const {sections, signals} = payload.routes[0].profile;
            assert.equal(sections[0].fitted,24);
            assert.equal(sections[0].seconds,15);
            assert.equal(signals[0].expected_seconds,4);
            assert.equal(sections[0].speed?.p99,level==='3' ? 70 : undefined);
            assert.equal(sections[0].limit,level==='3' ? 30 : undefined);
            assert.equal(signals[0].wait?.median,level==='3' ? 18 : undefined);
            if (level !== '3') assert.doesNotMatch(JSON.stringify(payload), /speed|limit|p99|median|passes|wait/);
            assert.doesNotMatch(JSON.stringify(payload), /curve/);
            assert.doesNotMatch(await (await fetch(origin+'/api/v1/geolines/all')).text(), /profile|speed|limit|curve|p99/);
        });
    }
});
