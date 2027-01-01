const express = require('ultimate-express');
const { limiter } = require('@middleware/limiter');
const shapes = require('@lib/line_shapes');
const Joi = require('joi');
const { openvgn } = require('oepnv-nuremberg');
const { traceVgnClient } = require('@lib/api_trace');
const router = new express.Router();

const vgn = traceVgnClient(new openvgn());

/* Plugin info*/
const PluginName = 'geoLines'; //This plugins name
const PluginRequirements = []; //Put your Requirements and version here <Name, not file name>|Version
const PluginVersion = '0.0.1'; //This plugins version

const lineSchema = Joi.object({
    line: Joi.string().pattern(/^[A-Z0-9]{1,12}$/).required(),
});

router.get('/', limiter(), async (req, res) => {
    const snapshot = await shapes.current();
    res.header('Cache-Control', 'no-store');
    res.json({
        asOf: snapshot?.asOf, days: snapshot?.days,
        lines: Object.entries(snapshot?.routes || {}).map(([line, { mode }]) => ({
            line, mode, days: snapshot.days,
        })),
    });
});

// One lightweight network view, without trip samples or speed profiles.
router.get('/all', limiter(), async (req, res) => {
    const snapshot = await shapes.current();
    res.header('Cache-Control', 'no-store');
    res.json({
        asOf: snapshot?.asOf, days: snapshot?.days,
        lines: Object.entries(snapshot?.routes || {}).map(([line, { mode, parts }]) => ({
            line, mode, routes: parts.map(({ direction, points }) => ({ direction, points })),
        })),
    });
});

router.get('/:line', limiter(), async (req, res) => {
    const { line } = await lineSchema.validateAsync(req.params);
    const entry = (await shapes.current())?.routes[line];
    if (entry?.parts.length) {
        if (entry.mode === 'Tram' && req.query.direction != null) {
            const dir = req.query.direction;
            if (dir !== 'H' && dir !== 'R') return res.status(400).json({ error: 'Ungültige Richtung' });
            const part = entry.parts.find(p => p.direction === dir);
            if (part) return res.json(part.points);
        }
        const parts = entry.parts.map(route => route.points);
        return res.json(entry.mode === 'Bus' ? parts : parts[0]);
    }
    if (!shapes.rails.includes(line) && !Object.hasOwn(require('../config/linesWithStops.json'), line)) {
        return res.status(404).json({ error: 'Unbekannte Linie' });
    }
    const lineData = await vgn.geoLines(line);
    if (!lineData?.Cords) return res.status(404).json({ error: 'Kein Verlauf vorhanden' });
    res.json(lineData.Cords);
});

module.exports = {
    router: router,
    PluginName: PluginName,
    PluginRequirements: PluginRequirements,
    PluginVersion: PluginVersion,
};
