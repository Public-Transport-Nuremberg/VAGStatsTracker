const express = require('ultimate-express');
const { expressCspHeader, INLINE, SELF } = require('express-csp-header');
const fs = require('fs');
const path = require('path');
const ejs = require('ejs');
const useragent = require('express-useragent');
const errorHandler = require('@middleware/errorhandler');
const { limiter } = require('@middleware/limiter');
const { mapData } = require('@lib/line_shapes');
const {
    getLiveMapPayload,
    linequerySchema,
    startLiveMapPositionWorker,
} = require('@lib/live_map');

const app = express();
app.set('catch async errors', true);
startLiveMapPositionWorker();
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.use(useragent.express());
app.use((req, res, next) => {
    // Compatibility for the observation endpoint's async body-reader helper.
    req.json = async () => req.body;
    next();
});

app.use(expressCspHeader({
    directives: {
        'default-src': [SELF],
        'script-src': [SELF, INLINE],
        'style-src': [SELF, INLINE],
        'font-src': [SELF],
        'img-src': [
            SELF,
            INLINE,
            'https://tile.openstreetmap.org/',
        ],
        'worker-src': [SELF, INLINE, 'blob:'],
        'connect-src': [
            SELF,
            'ws:',
            'wss:',
            `ws://${process.env.WebSocketURL}`,
            `wss://${process.env.WebSocketURL}`,
        ],
        'block-all-mixed-content': true,
    },
}));

const parseWebSocketQuery = (rawQuery) => {
    const query = {};
    for (const [key, value] of new URLSearchParams(rawQuery)) query[key] = value;
    return query;
};

// uWebSockets can send V8 one-byte strings as Latin-1. Text frames must contain
// UTF-8, including German stop names and vehicle metadata keys.
const sendWebSocketJson = (ws, payload) => ws.send(Buffer.from(JSON.stringify(payload), 'utf8'));

// Ultimate Express exposes the native uWebSockets application for WebSockets.
app.uwsApp.ws('/api/v1/live/map/ws', {
    idleTimeout: 60,
    maxPayloadLength: 1024,
    upgrade: (response, request, context) => {
        const validation = linequerySchema.validate(parseWebSocketQuery(request.getQuery()));
        if (validation.error) {
            response.writeStatus('400 Bad Request').end(validation.error.message);
            return;
        }

        response.upgrade(
            { query: validation.value, interval: null, closed: false, sending: false, revision: 0, requestId: 0 },
            request.getHeader('sec-websocket-key'),
            request.getHeader('sec-websocket-protocol'),
            request.getHeader('sec-websocket-extensions'),
            context
        );
    },
    open: (ws) => {
        const state = ws.getUserData();

        const sendSnapshot = async () => {
            if (state.closed || state.sending) return;
            state.sending = true;
            const { query, revision, requestId } = state;
            try {
                const data = await getLiveMapPayload(query, { validated: true });
                if (!state.closed && revision === state.revision) {
                    sendWebSocketJson(ws, { type: 'snapshot', requestId, data, timestamp: new Date().toISOString() });
                }
            } catch (error) {
                process.log.error(error);
                if (!state.closed && revision === state.revision) {
                    sendWebSocketJson(ws, { type: 'error', requestId, message: error.message || 'Failed to load live map data' });
                }
            } finally {
                state.sending = false;
                // A subscription changed during this read. Serve the latest range
                // immediately; intermediate ranges and their results are discarded.
                if (!state.closed && revision !== state.revision) void sendSnapshot();
            }
        };

        state.sendSnapshot = sendSnapshot;
        state.restartInterval = () => {
            clearInterval(state.interval);
            const interval = Number(process.env.LIVE_MAP_WS_INTERVAL_MS) || 1000;
            state.interval = setInterval(sendSnapshot, state.query.source === 'gps' ? Math.max(5000, interval) : interval);
        };
        state.restartInterval();
        void sendSnapshot();
    },
    message: (ws, rawMessage) => {
        const state = ws.getUserData();
        let requestId = null;
        try {
            const payload = JSON.parse(Buffer.from(rawMessage).toString('utf8'));
            if (payload.type !== 'subscribe') return;
            if (payload.requestId !== undefined) {
                if (!Number.isSafeInteger(payload.requestId) || payload.requestId < 0) throw new Error('Invalid requestId');
                requestId = payload.requestId;
            }

            const validation = linequerySchema.validate({
                source: payload.source ?? state.query.source,
                Linie: payload.Linie,
                Line: payload.Line,
                line: payload.line,
                pos1: payload.pos1,
                pos2: payload.pos2,
            });
            if (validation.error) throw validation.error;
            const sourceChanged = validation.value.source !== state.query.source;
            state.query = validation.value;
            state.requestId = requestId;
            state.revision++;
            if (sourceChanged) state.restartInterval();
            void state.sendSnapshot();
        } catch (error) {
            if (!state.closed) {
                sendWebSocketJson(ws, { type: 'error', requestId, message: error.message || 'Invalid websocket message' });
            }
        }
    },
    close: (ws) => {
        const state = ws.getUserData();
        state.closed = true;
        clearInterval(state.interval);
    },
});

const sendHtml = (res, filename) => {
    res.header('Content-Type', 'text/html');
    res.send(fs.readFileSync(path.join(__dirname, '..', 'public', filename)));
};

app.get('/', (req, res) => sendHtml(res, 'index.html'));
app.get('/livemap', (req, res) => sendHtml(res, 'livemap.html'));
for (const url of ['/linienverlauf', '/linienverlauf.html']) {
    app.get(url, (req, res) => {
        res.header('Cache-Control', 'private, no-store');
        sendHtml(res, 'linienverlauf.html');
    });
}
app.get('/linienverlauf/export.geojson', limiter(), require('@lib/line_shapes/geojson'));
app.get('/linienverlauf/daten/:line', limiter(), async (req, res) => {
    res.header('Cache-Control', 'private, no-store');
    const data = await mapData(req.params.line);
    if (!data) return res.status(404).json({ error: 'Unbekannte Linie' });
    res.json(data);
});
app.get('/livemap-test', (req, res) => sendHtml(res, 'livemap-test.html'));
app.get('/heatmap', (req, res) => sendHtml(res, 'heatmap.html'));
app.get('/histogram', (req, res) => sendHtml(res, 'histogram.html'));
app.get('/linestats', (req, res) => sendHtml(res, 'linestats.html'));
app.get('/departures', (req, res) => sendHtml(res, 'departures.html'));
app.get('/departures/history', (req, res) => sendHtml(res, 'departure-history.html'));
app.get('/router', (req, res) => sendHtml(res, 'router.html'));
app.get('/vehicleHistory/*', (req, res) => sendHtml(res, 'vehicleHistory.html'));
app.get('/vehicleHistoryGPS/*', (req, res) => sendHtml(res, 'vehicleHistoryGPS.html'));
app.get('/ontimelinechart', (req, res) => sendHtml(res, 'ontimelinechart.html'));
app.get('/api-logs', (req, res) => sendHtml(res, 'api-logs.html'));
app.get('/departure-discovery', (req, res) => sendHtml(res, 'departure-discovery.html'));
app.get('/stats', (req, res) => sendHtml(res, 'stats.html'));

app.get('/legal/legal', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'legal', 'legal.html'));
});

const apiv1 = require('@api');
app.use('/api/v1', apiv1);

const sendNotFoundResponse = (req, res, next) => {
    res.status(404);
    ejs.renderFile(path.join(__dirname, '..', 'views', 'error', 'error-xxx.ejs'), {
        statusCode: 404,
        message: 'Page not found',
        info: 'Request can not be served',
        reason: 'The requested page was not found',
        back_url: process.env.DOMAIN,
        domain: process.env.DOMAIN,
    }, (error, html) => {
        if (error) return next(error);
        res.header('Content-Type', 'text/html');
        return res.send(html);
    });
};

app.get('/*', (req, res, next) => {
    const requestedPath = decodeURIComponent(req.path);
    const publicDirectory = path.resolve(__dirname, '..', 'public');
    const resolvedPath = path.resolve(publicDirectory, `.${requestedPath}`);

    if (!resolvedPath.startsWith(`${publicDirectory}${path.sep}`) && resolvedPath !== publicDirectory) {
        return sendNotFoundResponse(req, res, next);
    }

    const extension = path.extname(resolvedPath).toLowerCase();
    const contentTypes = {
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.png': 'image/png',
        '.jpg': 'image/jpg',
        '.jpeg': 'image/jpg',
        '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
        '.html': 'text/html',
        '.json': 'application/json',
    };

    try {
        if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
            return sendNotFoundResponse(req, res, next);
        }
        res.header('Content-Type', contentTypes[extension] || 'application/octet-stream');
        res.header('Cache-Control', 'public, max-age=172800');
        return res.send(fs.readFileSync(resolvedPath));
    } catch (error) {
        return next(error);
    }
});

app.use(errorHandler);

module.exports = app;
