/* global ol */
'use strict';

const $ = id => document.getElementById(id);
const project = p => ol.proj.fromLonLat(p);
const format = n => n.toLocaleString('de-DE');
const used = c => ['bus', 'variant', 'recovered', 'arrival', 'detour', 'corridor', 'extension', 'confirmed', 'track'].includes(c.reason);
const stroke = (color, width, lineDash) => new ol.style.Stroke({ color, width, lineDash });
const lineStyle = (...strokes) => strokes.map(stroke => new ol.style.Style({ stroke }));
const dot = (color, radius, border) => new ol.style.Style({
    image: new ol.style.Circle({
        radius, fill: new ol.style.Fill({ color }), stroke: border && stroke(border, 1.5),
    }),
});
const vector = style => new ol.layer.Vector({ source: new ol.source.Vector(), style });
const gpsDots = [dot('rgba(105,52,174,.22)', 1), dot('rgba(105,52,174,.34)', 2)];
const layers = {
    final: vector(lineStyle(stroke('#fff', 8), stroke('#0052c6', 5))),
    vag: vector(lineStyle(stroke('#fff', 4, [9, 8]), stroke('#df5b0d', 3, [9, 8]))),
    gps: vector((_, resolution) => gpsDots[Number(resolution < 4)]),
    clusters: vector(),
    speed: vector(),
    lights: vector(),
};
layers.speed.setVisible(false);
const highlight = vector();
const trafficHighlight = vector();
const basemap = new ol.source.OSM();
const retried = new WeakSet();
basemap.on('tileloaderror', ({ tile }) => {
    if (retried.has(tile)) return;
    retried.add(tile);
    setTimeout(() => tile.load(), 1000);
});
const map = new ol.Map({
    target: 'map',
    layers: [new ol.layer.Tile({ source: basemap }), ...Object.values(layers), highlight, trafficHighlight],
    view: new ol.View({ center: project([11.077, 49.452]), zoom: 12 }),
});
const api = '/api/v1/geolines';
let data, mode, request, entries, selection, catalog;

function add(layer, geometry, style, index) {
    const feature = new ol.Feature({ geometry, index });
    if (style) feature.setStyle(style);
    layer.getSource().addFeature(feature);
    return feature;
}

function trackStyle(geometry, direction) {
    const color = direction === 'H' ? '#0052c6' : '#a12176';
    const base = lineStyle(stroke('#ffffffdf', 7), stroke(color, 4));
    const arrows = [];
    const length = geometry.getLength();
    for (let d = 48; d < length - 6; d += 112) {
        const [x,y] = geometry.getCoordinateAt(d / length);
        const [u,v] = geometry.getCoordinateAt((d+5) / length);
        arrows.push(new ol.style.Style({
            geometry: new ol.geom.Point([x,y]),
            image: new ol.style.RegularShape({
                points: 3, radius: 7, rotation: Math.atan2(u-x, v-y), rotateWithView: true,
                fill: new ol.style.Fill({ color }), stroke: stroke('white', 1.5),
            }),
        }));
    }
    const detail = base.concat(arrows);
    return (_, resolution) => resolution < 1.6 ? detail : base;
}

const speeds = ['#bd3658', '#eb8614', '#00836d', '#1856bc', '#7d8996']
    .map(color => lineStyle(stroke('#fff', 9), stroke(color, 6)));
const lightStyles = [dot('#fff4ca', 5, '#434633'), dot('#ffbd24', 6, '#332d22')];
function addProfile({ profile, direction, points }) {
    if (!profile) return;
    for (const section of profile.sections) {
        const { from, to, fitted } = section;
        const style = fitted == null ? 4 : fitted < 15 ? 0 : fitted < 30 ? 1 : fitted < 45 ? 2 : 3;
        const geometry = new ol.geom.LineString(points.slice(from, to + 1).map(project));
        add(layers.speed, geometry, speeds[style]).setProperties({ section, direction });
    }
    for (const light of profile.signals) {
        const geometry = new ol.geom.Point(project(points[light.vertex]));
        add(layers.lights, geometry, lightStyles[Number(light.expected_seconds != null)])
            .setProperties({ light, direction });
    }
}

function updateKeys() {
    const showSpeed = layers.speed.getVisible() && !layers.speed.getSource().isEmpty();
    $('speedKey').hidden = !showSpeed;
    $('key').hidden = showSpeed || !entries?.length || !layers.clusters.getVisible();
    highlight.setVisible(!showSpeed && layers.clusters.getVisible() && $('traffic').hidden);
}

function dismissTraffic() {
    trafficHighlight.getSource().clear();
    $('traffic').hidden = true;
    $('inspection').hidden = !entries?.length;
    updateKeys();
}

function showTraffic(feature) {
    const { section, light, direction } = feature.getProperties();
    const stats = light ? light.wait : section.speed;
    const unit = light ? ' s' : ' km/h';
    const measurements = $('measurements');
    measurements.replaceChildren();
    $('trafficInfo').textContent = '';
    function metric(title, value) {
        const group = document.createElement('div');
        const dt = document.createElement('dt'), dd = document.createElement('dd');
        dt.textContent = title;
        dd.textContent = value;
        group.append(dt, dd);
        measurements.append(group);
    }
    $('trafficTitle').textContent = (light ? 'Ampel' : 'Fahrprofil') + ' · ' + (direction === 'H' ? 'Hinfahrt' : 'Rückfahrt');
    if (light) {
        const wait = light.expected_seconds;
        $('trafficValue').textContent = wait == null ? 'Zeitverlust offen' : format(wait) + ' s je Durchfahrt geschätzt';
        if (light.passes != null) {
            $('trafficInfo').textContent = (stats?.samples || 0) + ' beobachtete Halte bei ' + light.passes
                + ' Durchfahrten · OSM ' + light.node;
            metric('Vergleichsfahrten', format(light.comparison_trips));
            metric('Davon abgeleitet', light.crossing_delay == null ? '–' : format(light.crossing_delay) + ' s');
        }
    } else {
        const speed = section.fitted ?? section.fallback_kmh;
        const seconds = section.seconds ?? (speed ? section.metres * 3.6 / speed : null);
        $('trafficValue').textContent = speed == null ? 'Tempo offen'
            : format(speed) + (section.fitted == null ? ' km/h · Ersatzwert' : ' km/h geschätzt');
        metric('Länge', format(section.metres) + ' m');
        metric('Fahrzeit', seconds == null ? '–' : oneDecimal.format(seconds) + ' s');
        if (section.trips != null) {
            $('trafficInfo').textContent = section.trips + ' Fahrten · ' + (stats?.samples || 0)
                + ' Messintervalle. ' + section.local_trips + ' Fahrten mit Messpunkt im Abschnitt.';
            metric('OSM-Tempolimit', section.limit ? section.limit + unit : '–');
            if (!section.osm) $('trafficInfo').textContent = 'Keine sichere Straßenverbindung';
        }
    }
    if (stats) {
        const upper = light ? ['Maximum', 'max'] : ['P99', 'p99'];
        for (const [label, field] of [['Minimum', 'min'], ['Mittelwert', 'avg'], ['Median', 'median'], ['P90', 'p90'], upper]) {
            metric(label, stats[field] == null ? '–' : format(stats[field]) + unit);
        }
    }
    trafficHighlight.getSource().clear();
    add(trafficHighlight, feature.getGeometry().clone(), light ? dot('#ffc43c', 9, '#18385d')
        : lineStyle(stroke('#163654', 11), stroke('#30e1cd', 6)));
    $('traffic').hidden = false;
    $('inspection').hidden = true;
    updateKeys();
    $('traffic').scrollIntoView({ block: 'nearest' });
}
$('dismiss').onclick = dismissTraffic;

function fit() {
    const extent = ol.extent.createEmpty();
    for (const layer of [layers.final, layers.vag]) ol.extent.extend(extent, layer.getSource().getExtent());
    if (ol.extent.isEmpty(extent)) ol.extent.extend(extent, layers.gps.getSource().getExtent());
    if (!ol.extent.isEmpty(extent)) map.getView().fit(extent, { padding: [72, 40, 50, 40], maxZoom: 17 });
}

function focus() {
    const { c } = entries[selection];
    map.getView().fit(new ol.geom.LineString([c.center, c.vag || c.center].map(project)),
        { padding: [85, 65, 65, 65], maxZoom: 18, duration: 250 });
}

const percent = new Intl.NumberFormat('de-DE', { style: 'percent', maximumFractionDigits: 2 });
const oneDecimal = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 1 });
function showComparison(direction) {
    const result = data.comparison?.[direction || 'all'];
    $('comparison').hidden = !result;
    if (!result) return;
    const { off_route, reduction, vag_metres, route_metres } = result;
    $('offRoute').textContent = percent.format(off_route);
    $('fitLabel').textContent = reduction < 0 ? 'GPS-Abstand erhöht' : 'GPS-Abstand reduziert';
    $('improvement').textContent = reduction == null ? '–' : percent.format(Math.abs(reduction));
    $('improvement').className = reduction > 0 ? 'better' : reduction < 0 ? 'worse' : '';
    $('meanDistances').textContent = vag_metres == null ? 'Keine GPS-Messungen' :
        'Ø GPS-Abstand · VAG ' + oneDecimal.format(vag_metres) + ' m → berechnet ' + oneDecimal.format(route_metres) + ' m';
}
function showWeights(members) {
    $('weights').hidden = !data.day_weights;
    if (!data.day_weights) return;
    const counts = data.day_weights.map(() => 0);
    for (const [, , day] of members) counts[day]++;
    const total = data.day_weights.reduce((sum, weight, day) => sum + weight * counts[day], 0);
    const newest = percent.format(counts[0] * data.day_weights[0] / total);
    $('weightSummary').textContent = 'Gewichtung · ' + newest + ' aus den letzten 24 h';
    $('weightRows').replaceChildren();
    data.day_weights.forEach((weight, day) => {
        const row = $('weightRows').insertRow();
        row.insertCell().textContent = `${day * 24}–${(day + 1) * 24} h`;
        row.insertCell().textContent = format(counts[day]);
        row.insertCell().textContent = counts[day] ? percent.format(weight / total) : '–';
        row.insertCell().textContent = percent.format(counts[day] * weight / total);
    });
}

function inspect(index, zoom = false) {
    highlight.getSource().clear();
    if (!entries.length) return;
    selection = (index + entries.length) % entries.length;
    const { c, dir, id } = entries[selection];
    $('identity').textContent = (dir === 'H' ? 'Hinfahrt' : 'Rückfahrt') + ' · Cluster ' + (id + 1);
    $('votes').textContent = format(c.votes);
    $('recent').textContent = format(c.recent);
    $('deviation').textContent = c.deviation === null ? '–' : c.deviation + ' m';
    $('spread').textContent = c.spread + ' m';
    $('decision').classList.toggle('used', used(c));
    $('decision').textContent = {
        bus: c.matched ? 'GPS-Cluster dem Straßenverlauf zugeordnet' : 'GPS-Mittelpunkt als Stützpunkt übernommen',
        recovered: 'Kurve durch weitere Fahrten bestätigt',
        variant: 'Zusätzlicher Linienast durch GPS und OSM bestätigt',
        arrival: 'Anfahrt zum Zielsteig durch weitere Fahrten bestätigt',
        corridor: 'Straßenverbindung bestätigt',
        extension: 'Neuer Linienast aus GPS und Gleisverlauf',
        track: 'GPS bestätigt das Richtungsgleis',
        confirmed: 'Neuen Linienast in Gegenrichtung bestätigt',
        detour: 'GPS ersetzt hier den VAG-Abschnitt',
        tram: 'VAG beibehalten · Abweichung unter 120 m',
        unconfirmed: 'VAG beibehalten · kein gesicherter Umleitungsabschnitt',
        support: 'Verworfen · weniger als ' + (mode === 'Tram' ? 8 : 3) + ' Fahrten',
        sparse: 'Verworfen · unter 60 % der Fahrt abgedeckt',
        isolated: 'Verworfen · weniger als drei verbundene Cluster',
    }[c.reason];
    if (used(c)) {
        for (const route of data.routes) {
            if (route.direction && route.direction !== dir) continue;
            const anchor = cluster => cluster.matched || cluster.center;
            const bounds = c.affected || c.corridor?.map(id => anchor(data.directions[dir].clusters[id])) || [anchor(c)];
            const [i, end] = bounds.map(([x, y]) => route.points.findIndex(p => p[0] === x && p[1] === y));
            if (i < 0) continue;
            const affected = end > i ? route.points.slice(i, end + 1) : route.points.slice(Math.max(0, i - 1), i + 2);
            add(highlight, new ol.geom.LineString(affected.map(project)),
                lineStyle(stroke('#093b53', 9), stroke('#30e1cd', 5)));
        }
    }
    if (c.matched) {
        add(highlight, new ol.geom.LineString([c.center, c.matched].map(project)), lineStyle(stroke('#008874', 2)));
        add(highlight, new ol.geom.Point(project(c.matched)), dot('#30e1cd', 5, '#093b53'));
    }
    if (c.vag) {
        add(highlight, new ol.geom.LineString([c.vag, c.center].map(project)),
            lineStyle(stroke('white', 5), stroke('#1f3146', 2, [4, 4])));
        add(highlight, new ol.geom.Point(project(c.vag)), dot('#df5b0d', 6, 'white'));
    }
    const members = data.directions[dir].gps.filter(([, i]) => i === id);
    showWeights(members);
    add(highlight, new ol.geom.MultiPoint(members.map(([p]) => project(p))), dot('#ffffff33', 4, '#722dae'));
    add(highlight, new ol.geom.Point(project(c.center)), dot('#ffffff55', 10, '#112740'));
    if (zoom) focus();
}

function largest() {
    return entries.reduce((best, { c }, i) => c.deviation > entries[best].c.deviation ? i : best, 0);
}

// Calendar dates come from the VAG service day, including after midnight.
function serviceDays(days) {
    const formatDay = new Intl.DateTimeFormat('de-DE', {
        weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'UTC',
    });
    const dates = days.map(day => Date.UTC(Math.trunc(day / 10000), Math.trunc(day / 100) % 100 - 1, day % 100));
    const ranges = [];
    for (let i = 0; i < dates.length; i++) {
        const start = dates[i];
        while (dates[i + 1] === dates[i] + 86400000) i++;
        const labels = start === dates[i] ? [start] : [start, dates[i]];
        ranges.push(labels.map(d => formatDay.format(d)).join(' – '));
    }
    return ranges.join(' · ');
}

function showBranches(routes) {
    const variants = routes.filter(r => r.variant_days?.length);
    $('variants').hidden = !variants.length;
    $('branches').replaceChildren();
    const counts = { H: 0, R: 0 };
    for (const { direction, points, variant_days } of variants) {
        const button = document.createElement('button');
        button.textContent = direction === 'H' ? 'Hinfahrt' : 'Rückfahrt';
        if (variants.filter(r => r.direction === direction).length > 1) button.textContent += ' ' + ++counts[direction];
        const days = document.createElement('small');
        days.textContent = serviceDays(variant_days);
        button.append(days);
        button.onclick = () => {
            const index = entries.findIndex(({ dir, c }) => dir === direction && c.reason === 'variant'
                && c.affected.every(([x, y], i) => {
                    const p = i ? points.at(-1) : points[0];
                    return p[0] === x && p[1] === y;
                }));
            dismissTraffic();
            if (index >= 0) inspect(index);
            map.getView().fit(new ol.geom.LineString(points.map(project)),
                { padding: [72, 40, 50, 40], maxZoom: 17, duration: 250 });
        };
        $('branches').append(button);
    }
}

function enabledModes() {
    return new Set(Array.from(document.querySelectorAll('#network input:checked'), input => input.value));
}

$('download').onclick = () => {
    const line = $('line').value;
    const params = new URLSearchParams({ line, speed: $('exportSpeed').checked ? '1' : '0' });
    if (line === 'all') params.set('modes', [...enabledModes()].join(','));
    else if ($('direction').value) params.set('direction', $('direction').value);
    const link = document.createElement('a');
    link.href = '/linienverlauf/export.geojson?' + params;
    link.download = '';
    link.click();
};

const styles = ['#56667b', '#008874'].map((color, i) => {
    const near = dot(color, 3 + i, 'white');
    const far = dot(color, 1.5);
    return (_, resolution) => resolution > 6 ? far : near;
});
function render(reset = true) {
    for (const layer of [...Object.values(layers), highlight]) layer.getSource().clear();
    const direction = $('direction').value;
    const hasDirection = data.routes.some(r => r.direction === direction);
    const routes = data.routes.filter(r => !direction || (hasDirection ? r.direction === direction : !r.direction));
    $('download').disabled = !routes.length;
    const tracks = mode === 'Tram' && routes.some(r => r.direction);
    $('tracks').hidden = !tracks;
    $('tracks').firstElementChild.hidden = direction === 'R';
    $('tracks').lastElementChild.hidden = direction === 'H';
    entries = [];
    let points = 0;
    for (const part of data.original) add(layers.vag, new ol.geom.LineString(part.map(project)));
    for (const route of routes) {
        const geometry = new ol.geom.LineString(route.points.map(project));
        add(layers.final, geometry, tracks ? trackStyle(geometry, route.direction) : undefined);
        addProfile(route);
    }
    showComparison(direction);
    const profiles = routes.map(r => r.profile).filter(Boolean);
    const sections = profiles.flatMap(p => p.sections);
    const lights = profiles.flatMap(p => p.signals);
    $('trafficLayers').hidden = !profiles.length;
    $('coverage').textContent = format(sections.filter(s => s.fitted).length) + ' / ' + format(sections.length);
    $('lightCount').textContent = lights.filter(s => s.expected_seconds != null).length + ' / ' + lights.length;
    for (const [dir, details] of Object.entries(data.directions)) {
        if (direction && direction !== dir) continue;
        points += details.gps.length;
        if (details.gps.length) add(layers.gps, new ol.geom.MultiPoint(details.gps.map(([p]) => project(p))));
        details.clusters.forEach((c, id) => {
            add(layers.clusters, new ol.geom.Point(project(c.center)), styles[Number(used(c))], entries.length);
            entries.push({ c, dir, id });
        });
    }
    $('source').textContent = !routes.length ? 'Keine Geometrie' : tracks ? 'VAG + GPS + OSM' : routes.some(r => r.direction) ? 'GPS + OSM'
        : entries.some(({ c }) => used(c)) ? 'VAG + GPS' : 'VAG';
    $('points').textContent = format(points);
    $('counts').textContent = entries.filter(({ c }) => used(c)).length + ' / ' + entries.length;
    const gaps = ['H', 'R'].reduce((sum, dir) => sum + Math.max(0, routes.filter(r => r.direction === dir && !r.variant_days).length - 1), 0);
    $('gaps').textContent = gaps ? gaps + (gaps === 1 ? ' offene Lücke' : ' offene Lücken') : '';
    showBranches(routes);
    $('inspection').hidden = !entries.length;
    $('largest').disabled = !data.original.length;
    for (const input of document.querySelectorAll('#layers input')) {
        input.disabled = layers[input.value].getSource().isEmpty();
    }
    dismissTraffic();
    inspect(largest());
    if (reset) fit();
    updateUrl(direction);
}

function updateUrl(direction) {
    const url = new URL(location.href);
    if (url.searchParams.get('line') !== $('line').value) url.searchParams.delete('center');
    url.searchParams.set('line', $('line').value);
    if (direction) url.searchParams.set('direction', direction);
    else url.searchParams.delete('direction');
    history.replaceState(null, '', url);
}

const modes = { Bus: ['bus', '#2363a9', 3], Tram: ['tram', '#c02b52', 4], UBahn: ['metro', '#007060', 5] };
function selectLine(line) {
    $('line').value = line;
    load();
}
function renderNetwork(reset = false) {
    const source = layers.final.getSource();
    source.clear();
    const enabled = enabledModes();
    const lines = data.lines.filter(l => l.routes.length).sort((a, b) => a.line.localeCompare(b.line, 'de', { numeric: true }));
    $('lineList').replaceChildren();
    for (const [type, [name, color, width]] of Object.entries(modes)) {
        const group = lines.filter(l => l.mode === type);
        $(name + 'Count').textContent = group.length;
        if (!enabled.has(type)) continue;
        const style = lineStyle(stroke('#ffffffbb', width + 2), stroke(color, width));
        for (const { line, routes } of group) {
            const geometry = new ol.geom.MultiLineString(routes.map(route => route.points.map(project)));
            add(layers.final, geometry, style).set('line', line);
            const button = document.createElement('button');
            button.className = name;
            button.textContent = line;
            button.onclick = () => selectLine(line);
            $('lineList').append(button);
        }
    }
    $('mode').textContent = source.getFeatures().length + ' Linien';
    $('download').disabled = source.isEmpty();
    $('lineHint').hidden = true;
    if (reset) fit();
}
for (const input of document.querySelectorAll('#network input')) input.onchange = () => renderNetwork();
function linesAt(pixel) {
    const hits = map.getFeaturesAtPixel(pixel, {
        layerFilter: layer => layer === layers.final, hitTolerance: 4,
    });
    return [...new Set(hits.map(feature => feature.get('line')).filter(Boolean))];
}
const lineOrder = new Intl.Collator('de', { numeric: true });
map.on('pointermove', event => {
    if ($('network').hidden) return;
    const lines = event.dragging ? [] : linesAt(event.pixel);
    const hint = $('lineHint');
    hint.hidden = !lines.length;
    $('map').style.cursor = lines.length ? 'pointer' : '';
    if (!lines.length) return;
    const label = (lines.length === 1 ? 'Linie ' : 'Linien ') + lines.sort(lineOrder.compare).join(', ');
    if (hint.textContent !== label) hint.textContent = label;
    const [x, y] = event.pixel;
    const [width, height] = map.getSize();
    hint.style.left = Math.max(4, Math.min(x + 12, width - hint.offsetWidth - 4)) + 'px';
    hint.style.top = (y >= hint.offsetHeight + 12 ? y - hint.offsetHeight - 8 : Math.min(y + 12, height - hint.offsetHeight - 4)) + 'px';
});
$('map').onpointerleave = () => { $('lineHint').hidden = true; };

async function load(initialDirection = '') {
    request?.abort();
    request = new AbortController();
    const line = $('line').value;
    const all = line === 'all';
    $('download').disabled = true;
    $('allLines').hidden = all;
    $('status').textContent = all ? 'Lade Liniennetz …' : 'Lade Linie ' + line + ' …';
    $('network').hidden = $('lineHint').hidden = true;
    $('map').style.cursor = '';
    $('direction').hidden = all;
    $('fit').textContent = all ? 'Gesamtes Netz' : 'Gesamte Linie';
    layers.final.setVisible(all || document.querySelector('#layers input[value=final]').checked);
    $('direction').disabled = true;
    $('comparison').hidden = true;
    $('traffic').hidden = $('speedKey').hidden = true;
    trafficHighlight.getSource().clear();
    $('inspection').hidden = $('layers').hidden = $('key').hidden = true;
    for (const layer of [...Object.values(layers), highlight]) layer.getSource().clear();
    try {
        const response = await fetch(all ? api + '/all' : '/linienverlauf/daten/' + encodeURIComponent(line), { signal: request.signal });
        if (!response.ok) throw new Error('Analyse nicht verfügbar.');
        data = await response.json();
        const stamp = new Date((data.asOf || catalog.asOf) * 1000).toLocaleString('de-DE', {
            dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Berlin',
        });
        $('stamp').textContent = 'Stand ' + stamp + ' · ' + catalog.days + ' Tage GPS';
        if (all) {
            $('network').hidden = false;
            $('status').textContent = '';
            renderNetwork(true);
            updateUrl('');
            return;
        }
        mode = catalog.lines.find(l => l.line === line).mode;
        $('mode').textContent = mode === 'UBahn' ? 'U-Bahn' : mode;
        $('direction').replaceChildren(new Option('Alle Richtungen', ''));
        for (const dir of Object.keys(data.directions)) {
            $('direction').add(new Option(dir === 'H' ? 'Hinfahrt' : 'Rückfahrt', dir));
        }
        if (data.directions[initialDirection]) $('direction').value = initialDirection;
        $('direction').disabled = $('direction').length === 1;
        $('status').textContent = '';
        $('layers').hidden = false;
        render();
    } catch (error) {
        if (error.name !== 'AbortError') $('status').textContent = 'Fehler beim Laden der Linie. ' + error.message;
    }
}

for (const input of document.querySelectorAll('#layers input')) {
    input.onchange = () => {
        layers[input.value].setVisible(input.checked);
        if (input.value === 'speed') {
            const url = new URL(location.href);
            if (input.checked) url.searchParams.set('speed', '1');
            else url.searchParams.delete('speed');
            history.replaceState(null, '', url);
        }
        dismissTraffic();
    };
}
$('fit').onclick = fit;
$('focus').onclick = focus;
$('largest').onclick = () => inspect(largest(), true);
$('prev').onclick = () => inspect(selection - 1, true);
$('next').onclick = () => inspect(selection + 1, true);
$('allLines').onclick = () => selectLine('all');
$('line').onchange = () => load();
$('direction').onchange = () => render(false);
map.on('singleclick', event => {
    if (!$('network').hidden) {
        const [line] = linesAt(event.pixel);
        if (line) selectLine(line);
        return;
    }
    const pick = target => map.forEachFeatureAtPixel(event.pixel, f => f, {
        layerFilter: layer => layer === target, hitTolerance: 5,
    });
    const traffic = pick(layers.lights) || pick(layers.speed);
    if (traffic) return showTraffic(traffic);
    const hit = pick(layers.clusters);
    if (hit) {
        dismissTraffic();
        inspect(hit.get('index'));
        $('inspection').scrollIntoView({ block: 'nearest' });
    }
});

async function init() {
    const response = await fetch(api);
    if (!response.ok) throw new Error();
    catalog = await response.json();
    if (!catalog.lines.length) {
        $('status').textContent = 'Noch keine Berechnung vorhanden. Nach dem ersten Tageslauf erscheinen hier die Linien.';
        return;
    }
    const params = new URLSearchParams(location.search);
    $('line').add(new Option('Alle Linien', 'all'));
    for (const { line } of catalog.lines.sort((a, b) => a.line.localeCompare(b.line, 'de', { numeric: true }))) {
        $('line').add(new Option('Linie ' + line, line));
    }
    const requested = params.get('line') || 'all';
    if (catalog.lines.some(l => l.line === requested)) $('line').value = requested;
    $('line').disabled = false;
    if (params.get('speed') === '1') {
        document.querySelector('#layers input[value=speed]').checked = true;
        layers.speed.setVisible(true);
    }
    await load(params.get('direction'));
    const [lon,lat] = (params.get('center') || '').split(',').map(Number);
    if (lon >= 10.4 && lon <= 11.8 && lat >= 49 && lat <= 50) {
        map.getView().setCenter(project([lon,lat]));
        map.getView().setZoom(18);
    }
}
init().catch(() => { $('status').textContent = 'Linien konnten nicht geladen werden.'; });
