const path = require('node:path');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { spawn } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { once } = require('node:events');
const { createClient } = require('@clickhouse/client');
const { openvgn } = require('oepnv-nuremberg');
require('dotenv').config({ path: path.resolve(__dirname, '../.env'), quiet: true });
const { directory, current, rails } = require('../lib/line_shapes');
const { ensureWorker } = require('../lib/line_shapes/worker');

async function localNetwork() {
    if (process.env.LINE_SHAPE_OSM) return path.resolve(process.env.LINE_SHAPE_OSM);
    const file = path.join(directory, 'mittelfranken.osm.pbf');
    const cached = await fs.stat(file).catch(() => null);
    if (cached && Date.now() - cached.mtimeMs < 7 * 86400000) return file;
    const temp = file + '.' + process.pid + '.tmp';
    try {
        console.error('Downloading OpenStreetMap data for Mittelfranken');
        const response = await fetch('https://download.geofabrik.de/europe/germany/bayern/mittelfranken-latest.osm.pbf',
            { signal: AbortSignal.timeout(240000) });
        if (!response.ok) throw new Error(`OSM HTTP ${response.status}`);
        await pipeline(response.body, createWriteStream(temp));
        if ((await fs.stat(temp)).size < 1000000) throw new Error('Incomplete OSM extract');
        await fs.rename(temp, file);
    } catch (error) {
        await fs.rm(temp, { force: true });
        if (!cached) throw error;
        console.warn('Using cached OSM extract:', error.message);
    }
    return file;
}

async function loadOriginals(lines) {
    const vgn = new openvgn();
    // geoLines() fetches this entire collection on every bus lookup.
    // Fetch it once per build, including lines missing in linesWithStops.
    const response = await fetch(vgn.vag_livemap_url + '/static/buslines/buslines.geojson',
        { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`Bus geometries HTTP ${response.status}`);
    const { features } = await response.json();
    if (!features?.length) throw new Error('Empty bus geometry collection');
    const originals = {};
    for (const line of lines) {
        let coords;
        if (rails.includes(line)) {
            const result = await vgn.geoLines(line);
            if (!result?.Cords?.length) throw new Error(`No VAG geometry for ${line}`);
            coords = result.Cords;
        } else {
            coords = features.find(f => String(f.properties?.name) === line)?.geometry?.coordinates;
        }
        originals[line] = !coords?.length ? [] : Array.isArray(coords[0][0]) ? coords : [coords];
    }
    return originals;
}

async function build(client, binary) {
    await fs.mkdir(directory, { recursive: true });
    const network = await localNetwork();
    const days = 7;
    const asOf = Math.floor(Date.now() / 1000);
    const from = asOf - days * 86400;
    console.error('Reading bus lines from ClickHouse');
    const listed = await client.query({
        query: `SELECT DISTINCT line FROM gps_fahrten
            WHERE source='vmi' AND operator='VAN' AND product='BUS'
              AND match(line, '^[A-Z0-9]{1,12}$')`,
        format: 'JSONEachRow',
    });
    const buses = await listed.json();
    const lines = [...new Set([...Object.keys(require('../config/linesWithStops.json')),
        ...buses.map(row => row.line)])];
    console.error(`Loading VAG geometries for ${lines.length} lines`);
    const originals = await loadOriginals(lines);
    const generation = String(Date.now());
    const folder = path.join(directory, generation);
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, '.line-builder'), generation);
    console.error(`Building routes from the last ${days} days of GPS observations`);
    const rows = await client.exec({
        query: `SELECT f.line, f.dir, cityHash64(f.day_of_operation, f.journey_id),
                    toUnixTimestamp(o.timestamp), o.longitude, o.latitude, ifNull(o.is_at_stop, 0),
                    if(empty(ifNull(o.current_stop,'')), 0, cityHash64(o.current_stop)),
                    if(empty(ifNull(o.next_stop,'')), 0, cityHash64(o.next_stop)),
                    ifNull(toUnixTimestamp(o.timestamp_previous),0),
                    if(empty(ifNull(o.next_stop,'')), 0,
                        cityHash64(splitByChar(':', ifNull(o.next_stop,''))[1])),
                    ifNull(toYYYYMMDD(toDateOrNull(if(position(f.day_of_operation, '.') = 3,
                        concat(substring(f.day_of_operation, 7, 4), '-', substring(f.day_of_operation, 4, 2),
                               '-', substring(f.day_of_operation, 1, 2)), f.day_of_operation))), 0)
                FROM gps_observations AS o
                ALL INNER JOIN (
                    SELECT gps_fahrt_id, line, day_of_operation, journey_id,
                        splitByChar(':', ifNull(journey_id,''))[4] AS dir
                    FROM gps_fahrten FINAL
                    WHERE source='vmi' AND operator='VAN' AND day_of_operation IS NOT NULL
                      AND line IN {lines:Array(String)} AND dir IN ('H','R')
                      AND product = multiIf(line IN ('U1','U2','U3'), 'UBAHN',
                        line IN ('4','5','6','7','8','10','11'), 'TRAM', 'BUS')
                ) AS f USING (gps_fahrt_id)
                PREWHERE o.source='vmi'
                  AND o.fetched_at > toDateTime({from:UInt32}) AND o.fetched_at <= toDateTime({asOf:UInt32})
                WHERE o.realtime_available = 1
                  AND o.timestamp > toDateTime({from:UInt32}) AND o.timestamp <= toDateTime({asOf:UInt32})
                  AND o.longitude BETWEEN 10.4 AND 11.8 AND o.latitude BETWEEN 49 AND 50
                FORMAT TabSeparated`,
        query_params: { lines, from, asOf },
        clickhouse_settings: { max_threads: 3 },
    });
    const worker = spawn(binary, [folder, network], {
        stdio: ['pipe', 'ignore', 'inherit'], windowsHide: true,
        // The worker receives its input via stdin and never needs database credentials.
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    try {
        worker.stdin.write(JSON.stringify({ originals, as_of: asOf }) + '\n');
        const [[code]] = await Promise.all([once(worker, 'close'), pipeline(rows.stream, worker.stdin)]);
        if (code !== 0) throw new Error(`line-builder exited with ${code}`);
    } catch (error) {
        worker.kill();
        throw error;
    }
    // Only switch readers to the new generation after both streams completed.
    const temp = path.join(folder, 'manifest.json');
    await fs.writeFile(temp, JSON.stringify({ generation, asOf, days }));
    await fs.rename(temp, path.join(directory, 'current.json'));
    for (const name of await fs.readdir(directory)) {
        if (!/^\d{13}$/.test(name) || Number(name) >= Date.now() - 3 * 86400000) continue;
        const marker = await fs.readFile(path.join(directory, name, '.line-builder'), 'utf8').catch(() => null);
        if (marker === name) await fs.rm(path.join(directory, name), { recursive: true, force: true });
    }
}

async function main() {
    console.error('Checking line-builder');
    const binary = await ensureWorker();
    if (process.argv.includes('--startup')) {
        const snapshot = await current();
        if (snapshot?.asOf > Date.now() / 1000 - 86400) {
            console.error('Reusing snapshot less than 24 hours old');
            return;
        }
        console.error(snapshot ? 'Snapshot outdated, rebuilding' : 'No snapshot, starting first build');
    }
    console.error(`Using ${binary}`);
    const client = createClient({
        url: `http://${process.env.CH_HOST}:${process.env.CH_PORT || 8123}`,
        username: process.env.CH_USER, password: process.env.CH_PASSWORD, database: process.env.CH_DATABASE,
        request_timeout: 300000, compression: { response: true },
        clickhouse_settings: { send_progress_in_http_headers: 1, http_headers_progress_interval_ms: '10000' },
    });
    try { await build(client, binary); } finally { await client.close(); }
}

main().catch(error => {
    console.error('Line build failed', error.message);
    process.exitCode = 1;
});
