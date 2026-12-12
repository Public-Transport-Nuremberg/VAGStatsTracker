(() => {
    const get = id => document.getElementById(id);
    const form = get('historyFilter');
    const stopInput = get('historyStop');
    const suggestions = get('historySuggestions');
    const from = get('historyFrom');
    const to = get('historyTo');
    const rows = get('historyRows');
    const status = get('historyStatus');
    const boardStatus = get('historyBoardStatus');
    const statsStatus = get('historyStatsStatus');
    const more = get('historyMore');
    const api = '/api/v1/departures/history';
    const timeZone = 'Europe/Berlin';
    const dateTime = new Intl.DateTimeFormat('de-DE', { timeZone, dateStyle: 'short', timeStyle: 'medium' });
    const calendar = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    const number = new Intl.NumberFormat('de-DE');
    const percentage = new Intl.NumberFormat('de-DE', { style: 'percent', maximumFractionDigits: 1 });
    const products = { UBahn: 'U-Bahn', Tram: 'Tram', Bus: 'Bus', SBahn: 'S-Bahn', RBahn: 'Regionalbahn' };
    const addDays = (date, days) => new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
    const today = calendar.format(new Date());
    from.max = to.max = today;
    from.value = addDays(today, -6);
    to.value = today;

    let station;
    let searchTimer;
    let searchRequest;
    let activeRequest;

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
        return minutes ? `${sign}${minutes} min ${absolute % 60} s` : `${sign}${absolute} s`;
    };
    const formatRate = value => value == null ? '–' : percentage.format(value / 100);
    const formatTime = timestamp => timestamp ? dateTime.format(new Date(timestamp)) : '–';

    const departureRow = departure => {
        const row = element('tr');
        const values = [
            formatTime(departure.AbfahrtszeitSoll),
            formatTime(departure.AbfahrtszeitIst),
            departure.FaelltAus ? 'Ausfall erfasst' : formatDelay(departure.Verspätung),
            [products[departure.Produkt], departure.Linienname].filter(Boolean).join(' ') || '–',
            departure.Richtungstext,
            departure.HaltesteigText,
        ];
        values.forEach((value, index) => {
            const style = index === 2 && (departure.FaelltAus || departure.Verspätung > 180) ? ' font-semibold text-vag-red' : '';
            row.append(element('td', value, `whitespace-nowrap px-4 py-3${style}`));
        });
        return row;
    };

    const breakdown = (target, groups, label, name) => {
        const table = element('table', '', 'w-full text-left text-sm');
        const heading = table.createTHead().insertRow();
        [label, 'Abfahrten', 'Zeitwerte', 'Pünktlich', 'Ø Abweichung', 'P99'].forEach(value => {
            const cell = element('th', value, 'whitespace-nowrap bg-slate-100 px-3 py-2');
            cell.scope = 'col';
            heading.append(cell);
        });
        const body = table.createTBody();
        groups.forEach(group => {
            const row = body.insertRow();
            [name(group), number.format(group.departures), number.format(group.delaySamples),
                formatRate(group.onTimePercentage), formatDelay(group.delaySeconds.mean),
                formatDelay(group.delaySeconds.p99)].forEach(value => {
                row.append(element('td', value, 'whitespace-nowrap border-b border-slate-100 px-3 py-2'));
            });
        });
        target.replaceChildren(table);
    };

    const renderStatistics = (data) => {
        const stats = data.overall;
        if (!stats.departures) {
            statsStatus.textContent = 'Für diese Auswahl liegen keine archivierten Abfahrten vor.';
            return;
        }
        statsStatus.textContent = `${number.format(stats.delaySamples)} Zeitwerte aus ${number.format(stats.departures)} archivierten Abfahrten`;
        const delay = stats.delaySeconds;
        const metrics = [
            ['Pünktlich', formatRate(stats.onTimePercentage)], ['Ø Abweichung', formatDelay(delay.mean)],
            ['Median (P50)', formatDelay(delay.p50)], ['P90', formatDelay(delay.p90)],
            ['P95', formatDelay(delay.p95)], ['P99', formatDelay(delay.p99)],
            ['Früheste Abweichung', formatDelay(delay.min)], ['Größte Abweichung', formatDelay(delay.max)],
            ['Zu früh', number.format(stats.early)], ['Über 3 min zu spät', number.format(stats.late)],
            ['Mind. 10 min zu spät', number.format(stats.atLeastTenMinutesLate)],
            ['Ohne Ist-Zeit', number.format(stats.unknownDelay)], ['Erfasste Ausfälle', number.format(stats.knownCancellations)],
        ];
        get('historyMetrics').replaceChildren(...metrics.map(([label, value]) => {
            const card = element('div', '', 'rounded-md border border-slate-200 bg-slate-50 p-3');
            card.append(element('dt', label, 'text-xs text-slate-600'), element('dd', value, 'mt-1 text-lg font-semibold text-slate-950'));
            return card;
        }));
        breakdown(get('historyByLine'), data.byLine, 'Linie', group => [products[group.product], group.line].filter(Boolean).join(' ') || 'Unbekannt');
        breakdown(get('historyByHour'), data.byHour, 'Stunde', group => `${String(group.hour).padStart(2, '0')}:00`);
        get('historyStats').hidden = false;
    };

    const loadPage = async (query) => {
        more.disabled = true;
        boardStatus.textContent = query.offset ? 'Weitere Abfahrten werden geladen …' : 'Abfahrten werden geladen …';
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
            const total = rows.childElementCount;
            get('historyBoard').hidden = total === 0;
            boardStatus.textContent = total ? `${number.format(total)} geladene Abfahrten · neueste zuerst` : 'Keine archivierten Abfahrten gefunden.';
            query.offset = data.Meta.NextOffset;
            get('historyPagination').hidden = query.offset === null;
        } catch (error) {
            if (activeRequest === query) boardStatus.textContent = error.message;
        } finally {
            if (activeRequest === query) more.disabled = false;
        }
    };

    more.addEventListener('click', () => loadPage(activeRequest));
    form.addEventListener('submit', async event => {
        event.preventDefault();
        closeSuggestions();
        const stopId = station?.VGNKennung ?? stopInput.value.trim();
        if (!/^\d+$/.test(stopId)) {
            stopInput.setCustomValidity('Bitte wähle eine Haltestelle aus den Suchergebnissen.');
            stopInput.reportValidity();
            return;
        }
        const days = (Date.parse(to.value) - Date.parse(from.value)) / 86400000 + 1;
        if (days < 1 || days > 31) {
            status.textContent = 'Wähle einen Zeitraum von 1 bis 31 Tagen.';
            return;
        }
        activeRequest?.controller.abort();
        const params = new URLSearchParams({ VGNKennung: stopId, From: from.value, To: addDays(to.value, 1) });
        const product = get('historyProduct').value;
        const line = get('historyLine').value.trim();
        if (product) params.set('Product', product);
        if (line) params.set('Line', line);
        // Freeze today's cutoff so both requests and subsequent pages use the same interval.
        if (to.value === today) params.set('To', new Date().toISOString());
        const query = { params, controller: new AbortController(), offset: 0 };
        activeRequest = query;
        rows.replaceChildren();
        get('historyTitle').textContent = station?.Haltestellenname || `VGN ${stopId}`;
        get('historyBoard').hidden = get('historyPagination').hidden = get('historyStats').hidden = true;
        get('historyResult').hidden = false;
        status.textContent = `${from.value.split('-').reverse().join('.')} bis ${to.value.split('-').reverse().join('.')} · Ortszeit Nürnberg`;
        statsStatus.textContent = 'Statistik wird berechnet …';

        void loadPage(query);
        try {
            const data = await request(`${api}/statistics?${params}`, query.controller.signal);
            if (activeRequest === query) renderStatistics(data);
        } catch (error) {
            if (activeRequest === query) statsStatus.textContent = error.message;
        }
    });
})();
