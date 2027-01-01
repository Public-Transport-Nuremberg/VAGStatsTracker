const path = require('node:path');
const fs = require('node:fs/promises');

const directory = path.resolve(process.env.LINE_SHAPE_DIR || path.join(__dirname, '../../data/lines'));
const rails = ['4', '5', '6', '7', '8', '10', '11', 'U1', 'U2', 'U3'];

let snapshot;
let pending;
let checkAfter = 0;

async function refresh() {
    try {
        const manifest = JSON.parse(await fs.readFile(path.join(directory, 'current.json'), 'utf8'));
        if (!/^\d{13}$/.test(manifest.generation)) throw new Error('Invalid generation');
        if (manifest.generation !== snapshot?.generation) {
            const folder = path.join(directory, manifest.generation);
            const routes = JSON.parse(await fs.readFile(path.join(folder, 'routes.json'), 'utf8'));
            snapshot = { ...manifest, folder, routes };
        }
    } catch (error) {
        if (error.code !== 'ENOENT') process.log?.warn?.(`Line snapshot: ${error.message}`);
    }
    return snapshot;
}

function current() {
    if (pending) return pending;
    if (Date.now() < checkAfter) return snapshot;
    checkAfter = Date.now() + 60000;
    pending = refresh().finally(() => { pending = null; });
    return pending;
}

function schedule() {
    if (process.env.LINE_SHAPE_SCHEDULE === 'false') return;
    const run = require('node:util').promisify(require('node:child_process').execFile);
    let running = false;
    async function rebuild(...args) {
        if (running) return;
        running = true;
        try {
            const { stderr } = await run(process.execPath, [path.join(__dirname, '../../tools/buildLines.js'), ...args],
                { windowsHide: true, timeout: 1800000 });
            if (stderr) process.log.system(`Line rebuild: ${stderr.trim()}`);
            await refresh();
        } catch (error) {
            process.log.error(`Line rebuild failed: ${error.message}`);
        } finally {
            running = false;
        }
    }
    const job = require('node-cron').schedule('15 4 * * *', () => rebuild(),
        { timezone: 'Europe/Berlin', noOverlap: true });
    void rebuild('--startup');
    return job;
}

// An unset log level must not inherit the logger's debug default.
const debugProfiles = process.env.LOG_LEVEL === '3';

function mapProfile({ sections, signals }) {
    if (debugProfiles) return { sections, signals };
    // Only the interpolation estimates are public. Keep sample statistics,
    // limits and the full time curve server-side.
    return {
        sections: sections.map(({ from, to, metres, fitted, fallback_kmh, seconds }) => ({
            from, to, metres, fitted, fallback_kmh, seconds,
        })),
        signals: signals.map(({ vertex, expected_seconds }) => ({ vertex, expected_seconds })),
    };
}

async function mapData(line) {
    if (!/^[A-Z0-9]{1,12}$/.test(line)) return null;
    const snapshot = await current();
    if (!snapshot || !Object.hasOwn(snapshot.routes, line)) return null;
    const file = await fs.readFile(path.join(snapshot.folder, line + '.json'), 'utf8');
    const { day_weights, original, directions, routes, comparison } = JSON.parse(file);
    return {
        day_weights, original, directions, comparison,
        routes: routes.map(({ direction, points, profile, variant_days }) => ({
            direction, points,
            ...(variant_days ? { variant_days } : {}),
            ...(profile ? { profile: mapProfile(profile) } : {}),
        })),
    };
}

module.exports = { directory, rails, current, schedule, mapData };
