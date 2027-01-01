const fs = require('node:fs/promises');
const path = require('node:path');
const { current } = require('./index');

// Each generation owns its route objects. Only retain public interpolation
// values, even on a debug server, and let old generations be collected.
const profiles = new WeakMap();
async function loadSections(folder, line, entry) {
    if (!profiles.has(entry)) {
        const { routes } = JSON.parse(await fs.readFile(path.join(folder, line + '.json'), 'utf8'));
        profiles.set(entry, routes.map(({ profile }) => profile?.sections.map(
            ({ from, to, fitted, fallback_kmh, seconds, metres }) => ({
                from, to, metres, seconds: seconds ?? null,
                speed_kmh: fitted ?? fallback_kmh ?? null,
                speed_source: fitted != null ? 'estimate' : fallback_kmh != null ? 'fallback' : null,
            }),
        )));
    }
    return profiles.get(entry);
}

async function download(req, res) {
    const { line = 'all', direction, modes = 'Bus,Tram,UBahn', speed = '1' } = req.query;
    if (typeof line !== 'string' || (line !== 'all' && !/^[A-Z0-9]{1,12}$/.test(line))
        || ![undefined, 'H', 'R'].includes(direction) || !['0', '1'].includes(speed)
        || typeof modes !== 'string' || !modes.split(',').every(m => ['Bus', 'Tram', 'UBahn'].includes(m))) {
        return res.status(400).json({ error: 'Ungültige Linienauswahl' });
    }
    const snapshot = await current();
    if (!snapshot) return res.status(503).json({ error: 'Keine Berechnung vorhanden' });
    const features = [];
    for (const [id, entry] of Object.entries(snapshot.routes)) {
        const { mode, parts } = entry;
        if (line === 'all' ? !modes.split(',').includes(mode) : line !== id) continue;
        const selected = direction && parts.some(p => p.direction === direction) ? direction : null;
        const profiles = speed === '1' && mode === 'Bus' ? await loadSections(snapshot.folder, id, entry) : [];
        for (const [part, route] of parts.entries()) {
            if (direction && route.direction !== selected) continue;
            const base = { line: id, mode, direction: route.direction };
            const add = (coordinates, properties) => features.push({
                type: 'Feature', properties, geometry: { type: 'LineString', coordinates },
            });
            if (profiles[part]?.length) {
                for (const section of profiles[part]) {
                    add(route.points.slice(section.from, section.to + 1), { ...base, part, ...section });
                }
            } else {
                add(route.points, speed === '1' ? { ...base, part, speed_kmh: null, speed_source: null } : base);
            }
        }
    }
    if (!features.length) return res.status(404).json({ error: 'Keine Linien für diese Auswahl' });
    const name = line === 'all' ? 'Liniennetz' : ['Linie', line, direction].filter(Boolean).join('-');
    res.header('Content-Type', 'application/geo+json; charset=utf-8');
    res.header('Content-Disposition', `attachment; filename="${name}.geojson"`);
    res.header('Cache-Control', 'private, no-store');
    res.send(Buffer.from(JSON.stringify({
        type: 'FeatureCollection',
        attribution: 'VAG · © OpenStreetMap contributors (ODbL) · https://www.openstreetmap.org/copyright',
        features,
    })));
}

module.exports = download;
