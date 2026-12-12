const express = require('ultimate-express');
const Joi = require('joi');
const { limiter } = require('@middleware/limiter');
const { departureHistory } = require('@lib/clickhouse');
const { StopObjectStore } = require('@lib/haltestellen_cache');
const { getDepartureHistory, sendJson } = require('@lib/departure_history');

const router = new express.Router();
const routingSchema = Joi.object({
    netvu: Joi.string().valid('vag', 'vgn').insensitive().required(),
    haltid: Joi.string().required(),
    line: Joi.string(),
});

const list = async (req, res) => {
    const { netvu, haltid, line } = await routingSchema.validateAsync(req.params);
    const pathOptions = {
        VGNKennung: netvu === 'vgn' ? haltid : undefined,
        VAGKennung: netvu === 'vag' ? haltid : undefined,
        ...(line ? { Line: line } : {}),
    };

    const { station, departures, metadata } = await getDepartureHistory(departureHistory, StopObjectStore, req.query, pathOptions);
    sendJson(res, {
        Metadata: metadata,
        Haltestellenname: station.Haltestellenname,
        VAGKennung: station.VAGKennung,
        VGNKennung: station.VGNKennung,
        Abfahrten: departures,
        Sonderinformationen: [],
    });
};

router.get('/:netvu/:haltid', limiter(), list);
router.get('/:netvu/:haltid/:line', limiter(), list);

module.exports = {
    router,
    PluginName: 'Historical PULS departures',
    PluginRequirements: [],
    PluginRouteAliases: ['/Abfahrten'],
    PluginVersion: '1.0.0',
};
