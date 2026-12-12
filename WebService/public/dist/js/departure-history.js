(() => {
    const { lineBadge, formatPlatform, featureBadges } = window.departurePresentation;
    const get = id => document.getElementById(id);
    const form = get('historyFilter');
    const stopInput = get('historyStop');
    const suggestions = get('historySuggestions');
    const to = get('historyTo');
    const rows = get('historyRows');
    const boardStatus = get('historyBoardStatus');
    const statsStatus = get('historyStatsStatus');
    const pagination = get('historyPagination');
    const retry = get('historyRetry');
    const chartButton = get('historyOpenChart');
    const dialog = get('historyChartDialog');
    const api = '/api/v1/departures/history';
    const timeZone = 'Europe/Berlin';
    const date = new Intl.DateTimeFormat('de-DE', { timeZone, dateStyle: 'short' });
    const time = new Intl.DateTimeFormat('de-DE', { timeZone, hour: '2-digit', minute: '2-digit' });
    const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const percentage = new Intl.NumberFormat('de-DE', { style: 'percent', maximumFractionDigits: 1 });
    const products = { UBahn: 'U-Bahn', Tram: 'Tram', Bus: 'Bus', SBahn: 'S-Bahn', RBahn: 'Regionalbahn' };
    const addDays = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
    const today = calendar.format(new Date());
    to.value = to.max = today;

    let station;
    let searchTimer;
    let searchRequest;
    let activeRequest;
    let chart;

    const element = (tag, value, className = '') => {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = value ?? '–';
        return node;
    };

    const request = async (url, signal) => {
        const response = await fetch(url, { signal });
        if (!response.ok) {
            const message = {
                400: 'Die Abfrageparameter sind ungültig.',
                404: 'Diese Haltestelle wurde nicht gefunden.',
                429: 'Zu viele Abfragen. Bitte versuche es gleich erneut.',
            }[response.status];
            throw new Error(message || 'Daten konnten nicht geladen werden.');
        }
        return response.json();
    };

    const closeSuggestions = () => {
        clearTimeout(searchTimer);
        searchRequest?.abort();
        suggestions.hidden = true;
    };

    stopInput.addEventListener('input', () => {
        station = null;
        stopInput.setCustomValidity('');
        closeSuggestions();
        const search = stopInput.value.trim();
        if (search.length < 2) return;

        searchTimer = setTimeout(async () => {
            const controller = new AbortController();
            searchRequest = controller;
            const numeric = /^\d+$/.test(search);
            const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const params = new URLSearchParams(numeric ? { VGNKennung: search } : { Haltestellenname: `%${escaped}%` });
            try {
                let results = await request(`/api/v1/stops/search?${params}`, controller.signal);
                if (controller.signal.aborted) return;
                if (numeric) results = results.filter(stop => Number(stop.VGNKennung) === Number(search));
                suggestions.replaceChildren(...results.slice(0, 12).map(stop => {
                    const button = element('button', `${stop.Haltestellenname} · ${stop.VGNKennung}`,
                        'block w-full border-b border-slate-100 px-3 py-2 text-left text-sm hover:bg-slate-100');
                    button.type = 'button';
                    button.addEventListener('click', () => {
                        station = stop;
                        stopInput.value = stop.Haltestellenname;
                        stopInput.setCustomValidity('');
                        closeSuggestions();
                        stopInput.focus();
                        form.requestSubmit();
                    });
                    return button;
                }));
                if (!results.length) suggestions.append(element('p', 'Keine Haltestelle gefunden.', 'p-3 text-sm text-slate-600'));
                suggestions.hidden = false;
            } catch (error) {
                if (error.name === 'AbortError') return;
                suggestions.replaceChildren(element('p', 'Haltestellensuche momentan nicht verfügbar.', 'p-3 text-sm text-slate-600'));
                suggestions.hidden = false;
            }
        }, 200);
    });

    document.addEventListener('click', event => {
        if (event.target !== stopInput && !suggestions.contains(event.target)) closeSuggestions();
    });
    form.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !suggestions.hidden) {
            closeSuggestions();
            stopInput.focus();
        }
    });

    const formatDelay = seconds => {
        if (seconds == null) return '–';
        const rounded = Math.round(seconds);
        const absolute = Math.abs(rounded);
        const sign = rounded < 0 ? '−' : rounded > 0 ? '+' : '';
        const minutes = Math.floor(absolute / 60);
        const remainder = absolute % 60;
        if (!minutes) return `${sign}${remainder} s`;
        return remainder && minutes < 60
            ? `${sign}${minutes}:${String(remainder).padStart(2, '0')} min`
            : `${sign}${minutes} min`;
    };
    const formatRate = value => value == null ? '–' : percentage.format(value / 100);

    const lineCell = (tag, line, product) => {
        const cell = element(tag, '', 'px-2 py-2 sm:px-4');
        cell.innerHTML = lineBadge({ Linienname: line, Produkt: product }, true);
        return cell;
    };

    const departureRow = departure => {
        const row = document.createElement('tr');
        const shownTime = new Date(departure.AbfahrtszeitIst || departure.AbfahrtszeitSoll);
        const plannedTime = time.format(new Date(departure.AbfahrtszeitSoll));
        const when = element('td', '', 'px-2 py-2 sm:px-4');
        const clock = element('span', time.format(shownTime), 'block font-semibold leading-tight text-slate-950 sm:text-base');
        clock.title = `Soll ${plannedTime}`;
        const delay = departure.Verspätung;
        const deviation = departure.FaelltAus ? 'Ausfall' : delay == null ? 'Sollzeit' : formatDelay(delay);
        const delayColor = departure.FaelltAus || delay > 0 ? 'text-vag-red' : delay < 0 ? 'text-vag-green' : 'text-slate-500';
        when.append(clock, element('span', date.format(shownTime), 'block text-xs leading-tight text-slate-500'),
            element('span', deviation, `block whitespace-nowrap text-xs font-medium leading-tight ${delayColor}`));

        const destination = element('td', '', 'px-2 py-2 sm:px-4');
        const destinationText = departure.Richtungstext || departure.Richtung;
        const direction = element('span', destinationText, 'block truncate font-medium text-slate-950');
        if (destinationText) direction.title = destinationText;
        destination.append(direction,
            element('span', `Fahrt ${departure.Fahrtnummer ?? '–'}`, 'block truncate font-mono text-xs text-vag-blue'));
        const platform = element('td', formatPlatform(departure.HaltesteigText || departure.Haltepunkt, '–'),
            'px-2 py-2 text-right text-slate-700 sm:px-4');
        const vehicle = element('td', '', 'hidden px-4 py-2 sm:table-cell');
        vehicle.append(element('span', departure.Fahrzeugnummer, 'block font-mono text-xs text-slate-600'));
        const badges = featureBadges(departure);
        if (badges) {
            const icons = element('span', '', 'mt-1 flex flex-wrap gap-1');
            icons.innerHTML = badges;
            vehicle.append(icons);
        }
        row.append(when, lineCell('td', departure.Linienname, departure.Produkt), destination, platform, vehicle);
        return row;
    };

    const setStatsStatus = (message) => {
        statsStatus.textContent = message;
        statsStatus.hidden = !message;
    };

    const renderStatistics = (data, query) => {
        if (!data.byLine.length) {
            setStatsStatus('Keine Statistik für diese Woche.');
            return;
        }
        const lines = [...data.byLine].sort((a, b) => (a.line || '').localeCompare(b.line || '', 'de', { numeric: true }));
        get('historyByLine').replaceChildren(...lines.map(group => {
            const row = document.createElement('tr');
            const line = lineCell('th', group.line, group.product);
            line.scope = 'row';
            const values = [
                formatRate(group.onTimePercentage), formatDelay(group.delaySeconds.p50), formatDelay(group.delaySeconds.max),
            ];
            row.append(line, ...values.map(value =>
                element('td', value, 'whitespace-nowrap px-2 py-2 text-right tabular-nums sm:px-4')));
            return row;
        }));
        query.hourly = data.byLineHour;
        chartButton.disabled = !query.hourly.some(group => group.delaySamples > 0);
        setStatsStatus('');
        get('historyStats').hidden = false;
    };

    chartButton.addEventListener('click', () => {
        const lines = new Map();
        for (const point of activeRequest.hourly) {
            if (!point.delaySamples) continue;
            const key = JSON.stringify([point.product, point.line]);
            if (!lines.has(key)) {
                const color = `hsl(${(213 + lines.size * 137.508) % 360}, 72%, 38%)`;
                lines.set(key, {
                    label: [products[point.product], point.line].filter(Boolean).join(' ') || 'Unbekannte Linie',
                    borderColor: color, backgroundColor: color, data: Array(24).fill(null), pointRadius: 2,
                });
            }
            lines.get(key).data[point.hour] = point.onTimePercentage;
        }
        dialog.showModal();
        chart = new window.Chart(get('historyChart'), {
            type: 'line',
            data: {
                labels: Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, '0')}:00`),
                datasets: Array.from(lines.values()),
            },
            options: {
                animation: false,
                maintainAspectRatio: false,
                interaction: { mode: 'index', intersect: false },
                scales: { y: { min: 0, max: 100, ticks: { callback: value => `${value} %` } } },
                plugins: {
                    tooltip: { callbacks: { label: item => `${item.dataset.label} · ${formatRate(item.parsed.y)}` } },
                },
            },
        });
    });
    dialog.addEventListener('close', () => chart?.destroy());

    const pageObserver = new IntersectionObserver(([entry]) => {
        if (entry.isIntersecting) void loadPage(activeRequest);
    }, { rootMargin: '0px 0px 240px' });

    const loadPage = async (query) => {
        if (!query || query.loading || query.offset === null) return;
        query.loading = true;
        pageObserver.unobserve(pagination);
        retry.hidden = true;
        boardStatus.textContent = query.offset ? 'Ältere Abfahrten werden geladen …' : 'Abfahrten werden geladen …';
        try {
            const params = new URLSearchParams(query.params);
            params.set('LimitCount', '50');
            params.set('Offset', query.offset);
            const data = await request(`${api}?${params}`, query.controller.signal);
            if (activeRequest !== query) return;
            if (!query.offset) {
                get('historyTitle').textContent = data.Stop;
                query.params.set('To', data.Meta.To);
            }
            rows.append(...data.Departures.map(departureRow));
            const hasDepartures = rows.childElementCount > 0;
            get('historyBoard').hidden = !hasDepartures;
            query.offset = data.Meta.NextOffset;
            boardStatus.textContent = !hasDepartures ? 'Keine Abfahrten in diesem Zeitraum.' :
                query.offset === null ? 'Alle Abfahrten für diesen Zeitraum geladen.' : '';
            if (query.offset !== null) pageObserver.observe(pagination);
        } catch (error) {
            if (activeRequest === query) {
                boardStatus.textContent = error.message;
                retry.hidden = false;
            }
        } finally {
            query.loading = false;
        }
    };

    retry.addEventListener('click', () => loadPage(activeRequest));
    form.addEventListener('submit', async event => {
        event.preventDefault();
        closeSuggestions();
        const stopId = station?.VGNKennung ?? stopInput.value.trim();
        if (!/^\d+$/.test(stopId)) {
            stopInput.setCustomValidity('Bitte wähle eine Haltestelle aus den Suchergebnissen.');
            stopInput.reportValidity();
            return;
        }
        activeRequest?.controller.abort();
        pageObserver.unobserve(pagination);
        const from = addDays(to.value, -6);
        const params = new URLSearchParams({ VGNKennung: stopId, From: from, To: addDays(to.value, 1) });
        // Freeze today's cutoff so both requests and subsequent pages use the same interval.
        if (to.value === today) params.set('To', new Date().toISOString());
        const departuresParams = new URLSearchParams(params);
        departuresParams.set('Sort', 'actual');
        const query = { params: departuresParams, controller: new AbortController(), offset: 0 };
        activeRequest = query;
        rows.replaceChildren();
        get('historyTitle').textContent = station?.Haltestellenname || `VGN ${stopId}`;
        get('historyBoard').hidden = get('historyStats').hidden = true;
        get('historyResult').hidden = false;
        get('historyPeriod').textContent = `${from.split('-').reverse().join('.')} bis ${to.value.split('-').reverse().join('.')}`;
        chartButton.disabled = true;
        setStatsStatus('Statistik wird geladen …');

        void loadPage(query);
        try {
            const data = await request(`${api}/statistics?${params}`, query.controller.signal);
            if (activeRequest === query) renderStatistics(data, query);
        } catch (error) {
            if (activeRequest === query) setStatsStatus(error.message);
        }
    });
})();
