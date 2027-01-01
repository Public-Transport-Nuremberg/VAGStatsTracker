# VAG Stats Tracker

Custom PGSql Export format.  

Data from the API is published under the Creative Commons Attribution 4.0 Int. license  
URL: https://opendata.vag.de/  

Download latest database export: [Download](https://drive.google.com/file/d/1WsdxNYbiaegu13yUydA3m48MArfmWu3V/view?usp=drive_link) - 27 January 2025 until 18 April 2026

# INFO
Please read the Disclaimer & Assumptions Section [HERE](#Disclaimer)

## LiveGPS

Der eigenständige Dienst `livegps` sammelt VMI-Fahrzeugobjekte unabhängig von PULS und archiviert Änderungen in ClickHouse. Er unterstützt ungefiltertes `all` (Standard) und einen sequenziellen `tiles`-Scan im Bayern-Bereich (8.9/47.2 bis 13.9/50.6). Redis hält aktuelle Objekt-/Fahrzeugdaten, GEO-Index, persistenten State/Watermark und einen durablen Archiv-Stream. Die Livemap bietet einen **Aktuell / GPS**-Schalter und lädt nur den sichtbaren Ausschnitt; GPS-Fahrzeuge zeigen das sekündlich aktualisierte Datenalter und verlinken auf ihre GPS-Historie. Fahrt-Stammdaten liegen in `gps_fahrten`, Positionsmeldungen in `gps_observations`. Migration 005 übernimmt die bisherige Historie. Details zu Aktualisierung, Anbindung, API und Tests stehen in der [GPS-Dokumentation](WebService/GPS.md).


[Try it out now](https://vagstats.ebg.pw/)  
[Install](#Install)  
## Goal
### Features
ToDo:
- [X] Track delays of everything
    - [X] Bus
    - [X] U-Bahn
    - [X] Tram
- [X] Live Map of ALL services
- [X] Generate Heatmaps of delays
- [X] Geoline API - Get exact WGS84 coordinates for lines with rails
- [X] Mutch faster Stops API
- [X] Departure board with station autocomplete and GPS closest station
- [X] Toplist

Things i´d like to do but got not enough time for:  
- [ ] Easy way to report delays or other stuff (Not directly to the company)
- [ ] Smart warnings of potential delays
- [ ] Link common delay causes to the average delay they cause
- [ ] Track Elevator malfunctions and duration
- [ ] Smarter departure lookup endpoint
- [ ] Smarter connection lookup endpoint
- [ ] Something like Flightradar24s "People on my plane"
- [ ] Smart alexa alarmclock (Alexa, wake me up so i´ll be in scool by 8 o´clock)
- [ ] New API Methods to extend the VAG PULS API (If i figure out how to install PGSQL Plugins, lol)
- [ ] More...

## Pictures:
### Real Time Map
![grafik](https://github.com/Public-Transport-Nuremberg/VAGStatsTracker/assets/35345288/1b42237a-1d7c-4da9-9092-963dad3c6972)  
### Vehicle + Accessibility info  
***For private vehicles this information isn't avaible and the VAG also doesn't know all the Vehicles (Laziness on their part)***  
Bus: (Operator) Displays AC Avaibility, Wheelchair Spots and Fule type (Diesel, Gasoline, Gas or Electro)  
![grafik](https://github.com/Public-Transport-Nuremberg/VAGStatsTracker/assets/35345288/b2e03bc6-3e08-493d-ac58-9e44ccb7c0c0)  
Tram: (Operator) and Door configuration (Wheelchair accessible or not)  
![grafik](https://github.com/Public-Transport-Nuremberg/VAGStatsTracker/assets/35345288/d35b4f6f-44f6-4aae-8169-28573de6fd2c)  

### Delay Heat Map
Displays all delays of a date or timespan on the map
![grafik](https://github.com/Public-Transport-Nuremberg/VAGStatsTracker/assets/35345288/a6953e61-28fb-4892-83ab-2da07ac3c001)


# Disclaimer
Disclaimer & Assumptions:
I thought a real time API would actualy reflect real time, during suspention of some lines due to extream heat the API and official Webpage still shows all suspended Lines as punctual. The official Page just picked random times where they get hidden.
However Puls actualy got a atribut "FaelltAus" thats set to true for those rides.
API at 28.06.2026 13:32
```
{
    "disabledLines": [
        {
            "fromTime": "2026-06-27T20:52:18.913Z",
            "lineId": "11",
            "toTime": "2026-06-30T00:00:18.913Z",
            "vehiclesOnly": true
        },
        {
            "fromTime": "2026-06-27T20:52:18.913Z",
            "lineId": "4",
            "toTime": "2026-06-29T00:00:18.913Z",
            "vehiclesOnly": true
        },
        {
            "fromTime": "2026-06-27T20:52:18.913Z",
            "lineId": "5",
            "toTime": "2026-06-29T00:00:18.913Z",
            "vehiclesOnly": true
        },
        {
            "fromTime": "2026-06-27T20:52:18.913Z",
            "lineId": "6",
            "toTime": "2026-06-29T00:00:18.913Z",
            "vehiclesOnly": true
        },
        {
            "fromTime": "2026-06-27T20:52:18.913Z",
            "lineId": "7",
            "toTime": "2026-06-29T00:00:18.913Z",
            "vehiclesOnly": true
        },
        {
            "fromTime": "2026-06-27T20:52:18.913Z",
            "lineId": "8",
            "toTime": "2026-06-29T00:00:18.913Z",
            "vehiclesOnly": true
        },
        {
            "fromTime": "2026-06-27T20:52:18.913Z",
            "lineId": "10",
            "toTime": "2026-06-29T00:00:18.913Z",
            "vehiclesOnly": true
        }
    ],
    "showMessage": true,
    "fromTime": "2026-06-27T20:52:18.913Z",
    "title": "Straßenbahnbetrieb vorübergehend eingestellt",
    "message": "<p>Aufgrund von Hitzeschäden können vorübergehend keine Straßenbahnen mehr fahren. Wir richten einen Ersatzverkehr mit Bussen ein. Weitere Details finden Sie auf <a href=\"https://www.vag.de/aktuelles/aktuelle-meldungen/detail/strassenbahnbetrieb-voruebergehend-eingestellt\" rel=\"noopener noreferrer\">vag.de<\/a>.<\/p>",
    "toTime": "2026-06-30T01:00:18.913Z"
}
```


## API
Avaible at: `/api/v1`

### Historische Abfahrten und Haltestellenstatistik

Die Seite `/departures/history` zeigt Abfahrten und Linienstatistiken für sieben Kalendertage bis zum gewählten Datum. Standardmäßig endet der Zeitraum heute.

| Endpunkt | Antwort |
| --- | --- |
| `GET /api/v1/abfahrten/{netvu}/{haltid}[/{line}]` | PULS-JSON mit `Metadata`, `Abfahrten` und Haltestellendaten. `netvu` ist `vgn` oder `vag`. |
| `GET /api/v1/departures/history` | Format der bestehenden Abfahrtsseite mit `Station`, `Departures` und `Meta`. Genau eine Kennung als `VGNKennung` oder `VAGKennung` angeben. |
| `GET /api/v1/departures/history/statistics` | Kennzahlen insgesamt (`overall`), nach Verkehrsmittel und Linie (`byLine`) und nach Soll-Abfahrtsstunde in Nürnberg (`byHour`). `byLineHour` enthält die Pünktlichkeitsquote und die Stichprobengröße pro Linie und Stunde. Die Haltestellenkennung wird wie bei `/departures/history` übergeben. |

- `From` und `To` begrenzen die Soll-Abfahrtszeit (Start inklusive, Ende exklusiv). Sie akzeptieren Zeitstempel mit Offset oder Datumswerte (`YYYY-MM-DD`) um Mitternacht in `Europe/Berlin`. Das Abfragefenster umfasst bis zu 31 Tage. Ein laufender Zeitraum endet spätestens jetzt.
- Ohne `From` und `To` endet das Fenster `TimeDelay` Minuten vor jetzt (Standard 0) und reicht von dort `TimeSpan` Minuten zurück (Standard 1440).
- `Line` filtert nach Linienname. `Product` akzeptiert mehrere kommagetrennte Produkte (`Bus,Tram,UBahn,SBahn,RBahn`).
- Die Abfahrtsliste ist nach Sollzeit absteigend sortiert. Mit `Sort=actual` sortiert sie nach Istzeit und verwendet bei fehlender Istzeit die Sollzeit. `LimitCount` liegt zwischen 1 und 100 (Standard 30). Für die nächste Seite `NextOffset` als `Offset` übergeben und das Antwortfenster `From` und `To` beibehalten.
- Die Statistik enthält P50, P90, P95 und P99, Minimum, Maximum und Mittelwert in Sekunden sowie die Anzahl früher, pünktlicher, verspäteter und mindestens 10 Minuten verspäteter Abfahrten. Pünktlich heißt 0 bis einschließlich 180 Sekunden. Der Pünktlichkeitsanteil basiert auf den vorhandenen Zeitwerten ohne bekannte Ausfälle.
- Ist-Zeit und Verspätung fehlen bei Ausfällen und bei unbekannter Abweichung. Ältere Archivdaten können fehlende Ist-Zeiten als 0 Sekunden enthalten. Die Ausfallzahl umfasst nur eindeutig als ausgefallen markierte Fahrten mit archiviertem Halt. Historische Sonderinformationen, Fahrtart und ursprüngliche Steigtexte wurden nicht gespeichert.

Beispiel für einen Tag: `/api/v1/abfahrten/vgn/704?From=2025-01-02&To=2025-01-03&Product=Tram`.

### Stops
`/search`: Look up a stop, even the once VAG dosn´t know because the data is broken  
Parameters:    
- Haltestellenname: String  
- VGNKennung: Int  
- VAGKennung: String  
- Latitude: Int -Min/Max=180 optional  
- Longitude: Int -Min/Max=180 optional  
- Produkte: String (Bus,Tram,Ubahn)  

`/location`:  
Parameters:    
- Latitude: Int -Min/Max=180 optional  
- Longitude: Int -Min/Max=180 optional  
- Radius: Number -Max=40000KM  

### Departures
`/station`: Live departures for a station. Prefers the station's VGN ID.
Parameters:
- VGNKennung: Int
- VAGKennung: String
- Product: String (UBahn,Tram,Bus) optional
- TimeSpan: Int optional
- TimeDelay: Int optional
- LimitCount: Int

`/closest`: Live departures for the closest station in a given radius.
Parameters:
- Latitude: Int -Min/Max=90
- Longitude: Int -Min/Max=180
- Radius: Number -Max=40000KM
- Product: String (UBahn,Tram,Bus) optional
- TimeSpan: Int optional
- TimeDelay: Int optional
- LimitCount: Int

### Geolines
`GET /api/v1/geolines` lists the available lines, products, build time and observation windows.
`GET /api/v1/geolines/:line` returns the computed WGS84 geometry (rail LineString coordinates, bus MultiLineString coordinates).
`GET /api/v1/geolines/all` returns the network geometries grouped by line and direction.
For tram lines, use `?direction=H` or `?direction=R` to select the track.

Open **Linienverlauf** from the homepage to compare sources, inspect individual GPS contributions and download the selected routes as GeoJSON.
The map displays estimated segment speeds, travel times and signal delays. The public Geolines API
remains geometry-only. Only an explicit `LOG_LEVEL=3` enables detailed statistics for everyone with
access to the inspector. Use this setting only on a private debug instance.
On Linux x86_64 and ARM64, WebService downloads the latest stable worker from GitHub Releases
into `line-builder/bin/` on startup and checks for updates before daily runs.
See [line-builder](line-builder/README.md) for setup, daily scheduling, thresholds and limitations.

### Toplists
`/delay/:list` Possible: by_stops, by_lines, by_vehicles  
Parameters:  
- at: String (YYYY-MM-DD)  
- from: String (YYYY-MM-DD) - Not fully added  
- to: String (YYYY-MM-DD) - Not fully added  
`/vehicle/distance/:at`: Returns all traveld (air distance) by Fahrzeugnummer (So no UBahn since that refers to KursID in this case, PVU, or connections that return -1 in the PULS API Response)  
- at: String (YYYY-MM-DD)  (Betriebstag)  

### Live
`/all` Returns all current trips   
`/map` Parameters:

- Linie: String (optional)
- source: `puls` (default) or `gps` (VMI positions from the livegps worker)
- pos1: WGS84 `longitude,latitude` (optional; requires pos2)
- pos2: WGS84 `longitude,latitude` (optional; requires pos1)

When both positions are supplied, only active trips inside the rectangle formed by
the two points are returned. Example: `/map?pos1=10.9,49.4&pos2=11.2,49.6`.

Bus trips and trips on lines `4`, `5`, `6`, `7`, `8`, `10`, `11`, `U1`, `U2`, and `U3` can include
an `EstimatedGPS` object with `Longitude` and `Latitude`. It is interpolated along
the line geometry using the current time between the last departure and next arrival.
The WebService live-map worker recalculates the position and refreshes the Redis GEO
index every second; unsupported lines return `null`.

### Metrics
`/api/v1/metrics` exposes the latest successful live-map worker snapshot as Prometheus gauges:

- `LiveMap_Trips`: total trips processed by the position worker.
- `LiveMap_EstimatedGPSTrips`: trips with an estimated GPS position.
- `LiveMap_StopFallbackTrips`: trips using their current stop as a position fallback.
- `LiveMap_MissingPositionTrips`: trips without coordinates valid for Redis GEO.
- Each trip metric also has a `ByProduct` variant with a `product` label, e.g.
  `LiveMap_EstimatedGPSTripsByProduct{product="Bus"}`. Products are `Bus`, `UBahn`,
  `Tram`, `SBahn`, `RBahn`, and `Unknown`; absent products report zero.
- `LiveMap_PositionsUpdated`: positions actually updated in Redis during the last refresh.
- `LiveMap_LastRefreshTimestamp`: last successful refresh as Unix seconds; zero before the first refresh.
- `LiveMap_RefreshDurationMilliseconds`: duration of the last successful refresh.

These values cover trips in the live GEO index, excluding trips that have only been
scheduled. They refresh independently of map requests and filters. A failed refresh
keeps the previous snapshot and timestamp; an empty successful refresh resets counts to zero.

### Heatmap
`/`:  
Parameters:   
- at: String (YYYY-MM-DD)   
- from: String (YYYY-MM-DD) - Experimentell  
- to: String (YYYY-MM-DD) - Experimentell  

### Statistics
`/lines`: Returns all autodetected lines  
`/delay/line`: Array of avrage delays, split into 1h time buckets, for a line.   
Parameters:  
- line: String (Alphanumeric)   
- days: Int (1-365)  
`/delay/percentage/week/product`: Avrage delay per week per product  
Parameters:  
- outerNegBound: Int (-3600 - +3600)  
- outerPosBound: Int (-3600 - +3600)  
- lowerInnerBound: Int (-3600 - +3600)  
- upperInnerBound: Int (-3600 - +3600)  
- years: Int (1-10)  
`/delay/percentage/month/product`: Avrage delay per month per product  
Parameters:  
- outerNegBound: Int (-3600 - +3600)  
- outerPosBound: Int (-3600 - +3600)  
- lowerInnerBound: Int (-3600 - +3600)  
- upperInnerBound: Int (-3600 - +3600)  
- years: Int (1-10)  

### Vehicle
`/history/:at/:id`    
`/servedStops/:at/:id`    
`/servedLines/:at/:id`    
Parameters:   
- id: Int (Fahrzeugnummer)  
- at: String (YYYY-MM-DD) (Betriebstag)  


## Install
### Windows
#### Requirements:
- Docker Desktop
- NodeJs 20
- PGAdmin (or other PG Interface)
- Some IDE
- Redis Insight (Optional)
#### Steps:
1. Create containers with `docker compose up -d` in some powershell window in the root of the repo.
2. Use SQL Tool (PGAdmin) to generate a DB. Default user `admin` and password `adminpassword`
3. You need to make a .env [Can be fond below](#EnvSetup) File in all programs you wanna use:
    - FahrtenProcessor (Tracks a ongoing trip)
    - FahrtenScanner (Finds new trips)
    - WebService (Provides /metrics endpoint and all API routes)
4. Run programs in order, start al programs from their root:
    - Go into /WebService and run `node index.js` wait till it its ready
    - Go into /FahrtenScanner and run `node index.js` (If you already had it running run `node /tools/clearRedis.js` to wipe the cache)
    - Go into /FahrtenProcessor and run `node index.js`
5. You know its working when Scanner shows a lot of things realy fast, and Processor starts picking up all the jobs over the next couple of seconds

## EnvSetup
### WebService
```env

# Application
APPLICATION=WebService
DOMAIN=http://localhost
FALLBACKLANG=de

# Logging
LOG_LEVEL=4# 0 = error, 1 = warning, 2 = info, 3 = debug, 4 = system
LOG_TYPE=console# console or stdout
LOG_COLOR=true# true or false
LOG_TEMPLATE=# leave empty for default or enter a custom template
LOG_STACK=false
SENTRY_DSN=#Optional

# Database PG
DB_HOST="localhost"
DB_PORT=5432
DB_NAME="<Your Generated DB Name"
DB_USER="admin"
DB_PASSWORD="adminpassword"

# Database Redis (Cache)
REDIS_USER="default"
REDIS_PASSWORD="example"
REDIS_HOST="localhost"
REDIS_PORT=6379
REDIS_DB=0

# Webserver
GLOBALWAITTIME=0 # Delay in ms until /src is loaded
EXTRAERRORWEBDELAY=0
PORT=80 # Port for webserver

# Reduced-memory operation (WebService; restart after changing)
LOW_MEMORY_MODE=false # true disables memory-intensive statistics APIs
LOW_MEMORY_TEXT="Wegen reduzierter Serverressourcen sind speicherintensive Statistiken vorübergehend deaktiviert."

# Security
# HashSalts can be modifyed any time but will not apply to existing hashes... also keep in mind 0 will disable the hash, then all hashed IPs will not work because its switches to direct IP comparison
SALTROUNDS=12 # Salt rounds for password hashing
WEBTOKENLENGTH=64 # Length of the Web Token
WebTokenDurationH=96 # How long the Web Token is valid for in hours
Web2FAValidForMin=5 # How long the 2FA token is valid for in minutes

# Limiter
DECREASEPERMIN=120 # Used for Limiter

# Proxy Settings
# This can be exploited if your proxy does not overwrite the headers
# It will also display a warning if proxyed requests are comming in but are not enabled here
CLOUDFLARE_PROXY=false
ANY_PROXY=false

# Cache Settings
CACHEDRIVER=local # Can also be redis

# HyperExpress Settings (Webserver)
HE_FAST_BUFFERS=false # If true, will use allocUnsafe
```

With `LOW_MEMORY_MODE=true` in `WebService/.env`, the following APIs return HTTP 503
with `code: LOW_MEMORY_MODE` before executing database queries:

- `/api/v1/statistics/delay/avrage/line` (line statistics)
- `/api/v1/statistics/delay/percentage/week/product` and `/month/product` (punctuality)
- `/api/v1/statistics/delay/histogram`
- `/api/v1/heatmap`
- `/api/v1/toplists/delay/:list` and `/api/v1/toplists/vehicle/distance/:at`

The homepage shows a banner containing `LOW_MEMORY_TEXT` as plain text. Empty or
missing text uses the default message above. Only `true` enables the mode (case
insensitive); the default is `false`. Restart the WebService to apply changes.
Live maps, departures, and `/api/v1/statistics/lines` remain available.

### FahrtenScanner & FahrtenProcessor
```env
APPLICATION=FahrtenScanner #or FahrtenProcessor

# LOGGING
LOG_LEVEL=4
LOG_TYPE=console# console or stdout
LOG_COLOR=true# true or false
LOG_TEMPLATE=# leave empty for default or enter a custom template
SENTRY_DDSN=

# GENERAL
PRODUCTS=UBahn,Bus,Tram # Things you wanna track
WATCHDOG_TIMEOUT=60

# Database PG
DB_HOST="localhost"
DB_PORT=5432
DB_NAME="<Your Generated DB Name"
DB_USER="admin"
DB_PASSWORD="adminpassword"

# Database Redis (Cache)
REDIS_USER="default"
REDIS_PASSWORD="example"
REDIS_HOST="localhost"
REDIS_PORT=6379
REDIS_DB=0

SCANBEFORE=30 # Scan before x seconds
SCAN_INTERVAL=5 # Scan every x minutes
DEPARTURE_DISCOVERY_ENABLED=true # Supplement getTrips with per-stop departure discovery
DEPARTURE_DISCOVERY_REQUEST_DELAY_MS=500 # Delay between API requests
DEPARTURE_DISCOVERY_TIMESPAN_MINUTES=10 # Normal request window; next request follows the last returned departure
DEPARTURE_DISCOVERY_EMPTY_TIMESPAN_MINUTES=60 # Window for empty-stop retries and hourly sparse-stop scans
ERROR_EXPIRE=600 # Expire errors after X seconds
```

### Upstream API trace

Configure a permanent admin token in the WebService environment and restart the service:

```env
ADMIN_TOKEN=replace-with-a-long-random-secret
# Optional; defaults to WebService/data/api-traces
API_TRACE_DIRECTORY=/var/lib/vagstats/api-traces
```

The environment token does not expire and grants all permissions, so it must be stored like a password. Existing KeyDB Webtokens remain supported.

At `/api-logs`, an admin can start one recording for 1–24 hours or stop it early. Requests, HTTP status codes, and responses from Scanner, Processor, and WebService are collected in KeyDB and written to a JSON file when the recording ends. Files are stored in `API_TRACE_DIRECTORY`; mount this directory as a persistent volume when the WebService runs in a container. The 24-hour / 1-GiB trace retention limit still applies.

Starting a recording returns a random ShareToken and a ready-to-copy `/api-logs?shareToken=...` link. That link can load only its associated recording without an admin token. The ShareToken is shown once and only its SHA-256 hash is stored by the server.

The departure discovery diagnostics at `/departure-discovery` no longer require an admin token. The map shows all stops, their current candidate/coverage state, the last departure request and result, and the estimated next request. Scanner diagnostics are stored below `SCANNER:DepartureDiscovery:*` in KeyDB.

### Project (Deliverd Nov 2024) - Just no longer got time to play with it :/
Unlike my other projects this project will be built around my learning curve to cloud like software architecture.  
Target Hardware:
- 4 Nodes each with:
- 8x ARMv8 SoC 
- 16 GB DDR4
- 1 TB NVME
- 1 Gbit/s LAN
