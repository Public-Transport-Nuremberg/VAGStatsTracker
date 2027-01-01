# Linienverläufe aus VAG, GPS und OpenStreetMap

Der Rust-Worker berechnet die Geometrien für die Livemap und die Geolines-API.
Die Diagnosekarte ist über **Startseite → Linienverlauf** oder direkt unter
`/linienverlauf?line=35&direction=R` erreichbar. **Alle Linien** zeigt die
berechneten Verläufe aus `GET /api/v1/geolines/all`, getrennt nach Verkehrsmittel.
Ein Klick auf eine Linie öffnet die Einzelanalyse. Der GPS-Modus der Livemap
zeigt weiterhin gemeldete Positionen. Nur die PULS-Schätzung interpoliert entlang der Linien.

**GeoJSON** exportiert die ausgewählte Linie und Fahrtrichtung oder bei
**Alle Linien** die ausgewählten Verkehrsmittel. Ohne **Mit Geschwindigkeit**
enthält die Datei ein `LineString`-Feature je Verlauf oder zusätzlichem Ast
in WGS84 mit `line`, `mode` und `direction`.

Mit der voreingestellten Geschwindigkeitsoption erhält jeder Profilabschnitt
ein eigenes Feature. `part` identifiziert den Verlauf innerhalb einer Linie.
`from` und `to` sind die nullbasierten, inklusiven Stützpunktindizes.
`metres` gibt die Länge an, `seconds` die Fahrzeit ohne Ampelwartezeit.
`speed_kmh` enthält die lokale Schätzung (`speed_source: estimate`) oder
den Ersatzwert für die Interpolation (`fallback`). Fehlen beide, ist die
Geschwindigkeit `null`. Strecken ohne Profil bleiben am Stück. GPS-Rohpunkte,
Tempolimits und Messstatistiken bleiben auch im Debug-Modus ausgeschlossen.

## Installation und Updates unter Linux

Auf Linux x86_64 und ARM64 lädt der WebService den Worker automatisch
aus den öffentlichen GitHub-Releases von `Public-Transport-Nuremberg/VAGStatsTracker`.
Er prüft beim Start und vor jeder Berechnung auf die höchste stabile
Version mit einem Tag wie `line-builder-v0.1.0`. Releases des VGN-Routers,
Entwürfe und Vorabversionen bleiben unberücksichtigt.

Der Dienst benötigt `tar`, Schreib- und Ausführungsrechte im lokalen
Verzeichnis `line-builder/bin/` sowie Schreibrechte im Datenverzeichnis.
Die Binary liegt je Architektur unter `line-builder/bin/linux-x86_64/`
oder `line-builder/bin/linux-aarch64/`. Git ignoriert diese Dateien.
Der WebService prüft das Archiv gegen `SHA256SUMS`, führt einen
Starttest mit `--version` aus und schaltet erst danach `current.json`
auf die neue Binary um. Bei einem Downloadfehler bleibt die bisherige
Version verwendbar, sofern ihre lokale Prüfsumme stimmt. Ohne Cache
sucht der Dienst zuerst nach `line-builder/bin/line-builder` und danach
nach `line-builder/target/release/line-builder`. Er ruft Cargo selbst nicht auf.
Fehlt auch diese Binary, bleibt die Karte beim letzten verfügbaren Datenstand.
Der nächste Tageslauf versucht den Download erneut.

Für die manuelle Installation die zur CPU passende Binary als
`line-builder/bin/line-builder` ablegen und vom Repository-Stamm aus
`chmod +x line-builder/bin/line-builder` ausführen. Beim nächsten Start
hat ein stabiles Release oder der geprüfte Cache weiterhin Vorrang.
Um ausschließlich die manuell installierte Datei zu verwenden, in
`WebService/.env` ihren absoluten Pfad als `LINE_SHAPE_BIN` eintragen.

## Linux-Release über GitHub Actions

Unter **Actions → Release line-builder → Run workflow** den gewünschten
Branch und einen eigenen Tag wie `line-builder-v0.1.0` wählen. Für eine
Vorabversion etwa `line-builder-v0.1.0-rc.1` eingeben und **prerelease**
aktivieren. Der Workflow testet und baut auf Ubuntu 24.04 für x86_64 und
ARM64. Nach beiden erfolgreichen Builds veröffentlicht er die Archive
und `SHA256SUMS`. Ein erneuter Lauf mit demselben Tag und Commit ersetzt
die Dateien des Releases.

Für die erste Installation das stabile Release vor dem Start des
WebService veröffentlichen. Die Archive enthalten das Programm,
diese Anleitung und die Lizenz.

## Einrichtung

Benötigt werden die installierten WebService-Abhängigkeiten,
ClickHouse ab Migration 005 und die vorhandenen `CH_*`-Variablen in
`WebService/.env`. Der Builder liest ausschließlich aus `gps_fahrten`
und `gps_observations`. Auf anderen Plattformen den Worker lokal mit
`cargo build --manifest-path line-builder/Cargo.toml --release --locked`
und Rust stable bauen oder `LINE_SHAPE_BIN` setzen.
Aus dem Repository-Stamm ausführen

```sh
cd WebService
npm ci
npm start
```

Der WebService berechnet beim Start im Hintergrund einen ersten Stand,
wenn noch keiner vorliegt oder der vorhandene mindestens 24 Stunden alt ist.
Danach startet er jeden Tag um **04:15 Uhr Europe/Berlin** einen eigenen
Prozess. `npm run build:lines` löst jederzeit einen manuellen Lauf aus.
Bei mehreren
Instanzen nur eine rechnen lassen und das Ausgabeverzeichnis gemeinsam
einbinden. Für einen externen Scheduler täglich `npm run build:lines` ausführen
und die interne Planung deaktivieren.

| Variable | Bedeutung |
| --- | --- |
| `LINE_SHAPE_BIN` | Eigene Binary per absolutem Pfad verwenden. Überspringt alle Downloads des Workers. |
| `LINE_SHAPE_AUTO_UPDATE=false` | GitHub-Abfragen deaktivieren und Cache, manuelle Installation oder lokalen Build verwenden |
| `LINE_SHAPE_DIR` | Eigenes Verzeichnis für Tagesstände, standardmäßig `WebService/data/lines` |
| `LINE_SHAPE_OSM` | Optionaler Pfad zu einem eigenen lokalen OSM-PBF. Deaktiviert den automatischen Download. |
| `LINE_SHAPE_SCHEDULE=false` | Automatischen Start- und Tageslauf inklusive Updateprüfung abschalten |

Für alle Linien zählen ausschließlich die letzten **168 Stunden** vor der
Berechnung. In jedem weiteren 24-Stunden-Intervall halbiert sich das Gewicht
einer Meldung. Von neu nach alt sind die Faktoren 64, 32, 16, 8, 4, 2 und 1.
Bei seltenen Fahrten können dadurch Lücken entstehen. Gibt es weder
GPS-Meldungen noch einen VAG-Verlauf, fehlt die Linie im Tagesstand.

Der Builder lädt beim ersten Lauf den [Mittelfranken-Auszug von Geofabrik](https://download.geofabrik.de/europe/germany/bayern/mittelfranken.html)
und aktualisiert ihn nach sieben Tagen. Bei einem Downloadfehler wird eine
vorhandene Kopie weitergenutzt. Das Routing läuft lokal, GPS-Daten verlassen
den Rechner dabei nicht. Straßendaten © [OpenStreetMap-Mitwirkende](https://www.openstreetmap.org/copyright)
unter ODbL. Beim Weitergeben von Geometrien und Daten die Herkunft angeben.

## Berechnung und Grenzen

* Berücksichtigt werden VMI-Echtzeitpunkte von `VAN` mit Zeitstempel im
  Zeitfenster und zur Linie passendem Produkt. Die Fahrt wird durch
  Betriebstag und JourneyIdentifier identifiziert. Die vierte Komponente
  trennt H/R. Meldungen ohne zuordenbare Richtung entfallen.
* Pro Fahrt werden die Zeitstempel sortiert. Wiederholungen unter 6 m,
  gleiche Zeitstempel und Sprünge über 33 m/s plus 40 m Toleranz entfallen.
  Eine gut abgedeckte Fahrt je Richtung liefert die Reihenfolge. Ab drei
  aktuellen Fahrten wird sie aus den letzten 24 Stunden gewählt. Bei der
  Auswahl zählt die gewichtete Unterstützung durch andere Fahrten je Rasterzelle.
  Hierfür bestimmt die letzte gültige Meldung das Alter der Fahrt.
* Die Projektion auf diese Fahrt bildet 35-m-Abschnitte. Pro Abschnitt
  zählt höchstens eine Position je Fahrt. Der Suchkorridor ist 110 m breit
  je Seite, bei historischen Punkten entlang einer aktuellen Referenz 35 m.
  Um eine dicht besetzte Position werden Punkte im Radius von 30 m gruppiert.
  Unter den Clustern mit genügend unabhängigen Fahrten gewinnt die höchste
  Gewichtssumme. Das Alter jeder einzelnen Meldung bestimmt ihr Gewicht
  für die Auswahl, die Lage des Zentrums und die Streuung. Die Mindestanzahl
  der Fahrten bleibt unabhängig von der Gewichtung.
* **Bus** übernimmt ab drei Fahrten die Zentren verbundener Cluster.
  Bei Abständen von 120 bis 1.500 m prüft der Builder zuerst eine
  gerichtete Straßenverbindung. Über 250 m braucht sie zusätzliche Belege.
  Dazu zählen ein passender VAG-Korridor, Zwischenpunkte in höchstens
  25 m Abstand zum Weg oder bis 650 m Luftlinie mindestens drei Fahrten,
  die beide Enden in dieser Reihenfolge unmittelbar nacheinander melden.
  Die Zwischenpunkte dürfen entlang der Straße höchstens 275 m auseinanderliegen.
  Ein rückwärts verlaufendes VAG-Stück kann den Korridor bestätigen.
  Falls an einer Schleife beide Prüfungen scheitern, bezieht der Builder
  bis 650 m Luftlinie auch den nächsten bestätigten GPS-Punkt in die Suche
  ein. Dann müssen mindestens zwei Zwischencluster den gerichteten Weg
  bestätigen und dieser muss innerhalb von 25 m zur VAG-Linie bleiben.
  Als Ersatz bei fehlender Straßenverbindung kommen nur VAG-Stützpunkte
  in Fahrtrichtung mit zwei Anschlüssen innerhalb von 40 m infrage.
  Ohne passende Verbindung trennen Abstände über 250 m die Linie.
  Teile unter drei Clustern entfallen. Bei weniger als 60 % der Referenzlänge
  wird nach Möglichkeit auf VAG zurückgegriffen.
* **Tram** bevorzugt die VAG-Linie. Eine Umleitung zwischen zwei bestehenden
  Anschlüssen braucht drei aufeinanderfolgende
  bestätigte Cluster mit je mindestens acht Fahrten und mindestens 120 m
  Abweichung. Er muss beidseits mit höchstens 40 m Abstand anschließen.
  Große Sprünge, unplausible Längen und überlappende Ersetzungen entfallen.
  Neue Endäste können auch mit nur einem Anschluss übernommen werden. Dafür
  müssen beide Richtungen mindestens 250 m gemeinsamen VAG-Verlauf zeigen
  und je drei Cluster mit mindestens 120 m Abweichung, acht Fahrten und
  drei Fahrten aus den letzten 24 Stunden aufweisen. Der neue Endpunkt
  muss mindestens 300 m vom Anschluss entfernt liegen. Zwischen bestätigten
  Clustern sind bis zu 550 m zulässig, wenn das OSM-Straßenbahngleis
  durchgängig ist. Mindestens 75 % der bestätigenden Cluster müssen
  innerhalb von 50 m zum Gleis liegen und mindestens drei Viertel der
  Strecke abdecken. Bei getrennten Ankunfts- und Abfahrtspositionen
  prüft der Builder den Gleisweg über die Wendeschleife. Die Karte
  unterscheidet den übernommenen Ast und die bestätigende Gegenrichtung.
* **U-Bahn** übernimmt ausschließlich das Original. GPS dient dem Vergleich.

## Richtungsgleise für Straßenbahnen

Nach der Prüfung der Linienäste bestimmt der Builder anhand der Reihenfolge
der GPS-Cluster, wie H und R zur VAG-Geometrie liegen. Für beide Richtungen
sucht er gemeinsam einen Weg auf den OSM-Gleisen (`railway=tram`).
Er berücksichtigt Einbahnregeln und schließt abrupte Gleiswechsel an
Kreuzungen aus. Der Abstand zum bestätigten Verlauf und zu den aktuellen
GPS-Clustern der jeweiligen Richtung geht in die Wegkosten ein.
Die beiden Wege sollen sich am selben Bahnsteig auf derselben Gleiskante
treffen. Bei getrennten Gleisen sind bis zu 12 m Abstand zwischen den
Endpunkten erlaubt. Es entsteht keine künstliche Verbindung dazwischen.
Eine Schleife kann zum Teil zur Anfahrt und zum Teil zur Abfahrt gehören.

Für beide Wege prüft der Builder die Länge und in beiden Projektionen
höchstens 120 m Abstand zum bestätigten Verlauf. Wenn die Prüfung fehlschlägt,
bleibt die gemeinsame Geometrie erhalten. Bei dicht benachbarten Gleisen
bleibt die konkrete Gleiswahl eine Schätzung.

Auf der Karte steht Blau für H und Magenta für R. Beim Hineinzoomen zeigen
Pfeile die Fahrtrichtung. `GET /api/v1/geolines/7?direction=H` bzw.
`?direction=R` liefert die Einzelgeometrie. Ohne Richtungsparameter
bleibt das bisherige Format mit einer Koordinatenliste erhalten.
Die Analyse und die Netzansicht liefern beide Wege.

Die Ausgabe zeigt den dominanten Verlauf je Richtung und bestätigte
zusätzliche Busäste. Kurzführungen und Schleifen können unvollständig sein.
Eine Abweichung ist ein Prüfhinweis, kein Nachweis einer offiziellen Umleitung.

## Straßenabgleich für Busse

Für gerichtete GPS-Verläufe bildet Rust einen lokalen Graphen der befahrbaren
Straßen. Er berücksichtigt Einbahnstraßen, Kreisverkehre, Busfreigaben,
Busspuren auf eigenen Wegen und Abbiegebeschränkungen mit einem einzelnen
Via-Knoten.

Pro Stützpunkt kommen zunächst höchstens acht gerichtete Straßenstücke innerhalb
von 32 m infrage. Die Zuordnung bewertet die gesamte Punktfolge. Eine
begrenzte Dijkstra-Suche verbindet die Kandidaten, wobei auch die
Einfahrtrichtung am nächsten Knoten erhalten bleibt. So kann die Linie
zwischen zwei Messungen um eine Ecke führen. Ohne plausible Verbindung
bleibt die direkte Verbindung als Rückfall erhalten. Sie ist im Profil mit
`osm: false` gekennzeichnet und liefert keine Geschwindigkeitsmessung.
Tram, U-Bahn und reine VAG-Rückfälle bleiben unverändert.

Bleibt in einem Teilstück genau eine Lücke mit höchstens 160 m Luftlinie,
prüft der Builder an beiden Enden bis zu 32 Straßenstücke. Ein längerer
Weg durch eine Schleife darf höchstens 220 m zusätzlich kosten und muss
der VAG-Linie oder bereits verwendeten Straßen folgen. Der restliche
Verlauf muss gleich bleiben. Der gewichtete GPS-Abstand muss sowohl
unbegrenzt als auch mit einer Obergrenze von 60 m je Messung sinken.
Für die jüngsten 24 Stunden darf der begrenzte Abstand nicht steigen.

Endet die Referenzfahrt vor dem Busbahnhof, prüft der Builder den häufigsten
letzten Zielsteig nach Tagesgewicht. Die Steigposition stammt aus gemeldeten
Starthalten mindestens dreier Fahrten derselben Linie am **identischen Steig**.
Die Abfahrt der Gegenrichtung kann so den Ort des Steigs liefern.
Für die Anfahrt müssen mindestens drei weitere Ankunftsmeldungen und die
gewichtete Mehrheit der betrachteten Positionen zur gerichteten Straße passen.
Die erweiterte Referenz ordnet die GPS-Punkte bis zum Ziel neu. Die
OSM-Stützpunkte erhalten dabei keine eigenen Stimmen.

Anschließend prüft der Builder bisher ungenutzte GPS-Punkte je Buslinie und
Richtung. Für eine Korrektur müssen mindestens zehn verschiedene Fahrten
den neuen Verlauf bestätigen, darunter mindestens drei aus den letzten 24
Stunden. Jede Fahrt zählt pro Lücke höchstens einmal.

* Bei 120 bis 800 m Straßenweg zwischen zwei Stützpunkten müssen dieselben
  Fahrten vor und nach der Kurve in dieser Reihenfolge zum bisherigen Weg
  passen. Auf beiden Seiten sind dafür jeweils bis zu 180 Sekunden zulässig.
* Fehlt eine Anfahrt zum Ziel, zählen für die gewichtete Mehrheit der
  Haltestelle alle Steige zusammen. Innerhalb dieser Haltestelle muss ein
  einzelner Steig die Mehrheit haben. Nur dessen Anfahrten bestimmen die
  letzte wiederholt beobachtete Position, bis zu 350 m vom bisherigen Ende.
  Der Weg zwischen unterschiedlichen Ankunfts- und Abfahrtssteigen bleibt offen.

Die neue OSM-Verbindung muss durchgehend befahrbar sein und den übrigen
Verlauf unverändert lassen. Der gewichtete GPS-Abstand muss sowohl mit
allen Abständen als auch bei einer Begrenzung auf 60 m je Messung sinken.
Für die jüngsten 24 Stunden darf der begrenzte Abstand nicht steigen.
Die Karte markiert bei einem Klick auf den Cluster den ganzen korrigierten
Abschnitt (`recovered` für Kurven, `arrival` für Anfahrten).

### Zusätzliche Busäste

Bei einem durchgehenden Hauptverlauf je Richtung prüft der Builder auch
VAG-Abschnitte von 300 bis 2.000 m Länge mit mindestens 200 m Abstand
an der weitesten Stelle. Ein solcher Ast braucht mindestens zehn Fahrten
an mindestens zwei VAG-Betriebstagen im 168-Stunden-Fenster. Für diese
separaten Äste genügt auch eine Bestätigung an früheren Tagen. Dadurch
bleibt etwa eine Werktagsvariante über ein langes Wochenende sichtbar.
Die Tagesgewichte für GPS-Cluster und Hauptverlauf gelten weiterhin.

Die GPS-Meldungen müssen in Fahrtrichtung zur Abzweigung und Wiedereinfahrt
passen. Bei einem offenen Ende muss der gemeldete Ziel- oder Startsteig
aus Abfahrten derselben Linie bekannt sein. Zwei GPS-Cluster und ein
durchgehend befahrbarer OSM-Weg sind erforderlich. Der Hauptverlauf bleibt
erhalten. Zusätzliche Äste erhalten eigene Zeitprofile und erscheinen in
der Karte mit `variant_days` (beobachtete Betriebstage als YYYYMMDD).
Die Auswahl eines Astes zeigt seinen Verlauf und ein bestätigendes
Cluster. Die Tage beschreiben Beobachtungen im Archiv. Aus ihnen lässt
sich kein verbindlicher Fahrplan für kommende Werk- oder Feiertage ableiten.

Endet die aktuelle Referenzfahrt früher, prüft der Builder zusätzlich
längere Fahrten zum selben äußeren Steig. Das funktioniert auch bei
unvollständiger VAG-Geometrie. Ein solcher Ast beginnt oder endet exakt
auf dem ersten oder letzten Punkt der Hauptstrecke. Der äußere Steig muss
500 bis 3.000 m Luftlinie vom Anschluss entfernt liegen. Melden weniger
als zehn Fahrten eine Position im Umkreis von 45 m um den Anschluss,
zählen zusätzlich Positionen entlang der ersten bzw. letzten 120 m
der Hauptstrecke mit höchstens 45 m seitlichem Abstand.

Aus den Fahrten bildet der Builder eigene GPS-Cluster und prüft den
gerichteten OSM-Weg bis maximal 7.500 m Länge. Mindestens zehn Fahrten
an zwei oder mehr Betriebstagen müssen jeweils mindestens 60 % des Astes
in Fahrtrichtung belegen. Erforderlich sind mindestens vier bestätigte
Cluster, bei mehr als 3.500 m Straßenweg im Mittel mindestens eines pro
250 m. Vom ersten und letzten Cluster bis zum jeweiligen Ende dürfen
höchstens 400 m liegen. Zwischen zwei Clustern sind bis zu 700 m statt
400 m zulässig, wenn der OSM-Weg im mittleren Teil höchstens 35 m vom
VAG-Verlauf abweicht. Die ersten und letzten 75 m bleiben dabei für
Abbiegevorgänge frei. So kann die 31 bei verkürztem Feiertagsverkehr
den längeren Ast von Neunhof über Boxdorf nach Großgründlach behalten.

Bei einer Einbahnschleife kann die VAG-Geometrie nur die Zufahrt enthalten.
Innerhalb von 200 m um den Endsteig darf die gerichtete Abfahrt bis zu
65 m statt 35 m von dieser Geometrie abweichen. Dazu prüft der Builder
die Reihenfolge der Meldungen erneut auf dem OSM-Weg. Mindestens zehn
Fahrten müssen ein gemeinsames Cluster bestätigen, dessen Zentrum mehr
als 15 m näher an diesem Weg als an der VAG-Geometrie liegt.

## Vergleich mit der VAG

Die Karte zeigt den Vergleich je Richtung und für die gesamte Linie.
Fehlt die VAG-Geometrie, entfällt der Vergleich.

* **Strecke > 30 m entfernt** ist der Anteil der berechneten Strecke,
  der mehr als 30 m vom nächstgelegenen VAG-Abschnitt entfernt liegt.
  Gemessen wird längengewichtet an den Mittelpunkten von Teilstücken
  bis zu fünf Metern. Lücken zählen nicht als gefahrene Strecke.
* **GPS-Abstand** vergleicht den mittleren Abstand der gleichen GPS-Punkte
  zum Original und zur berechneten Linie in der jeweiligen Richtung.
  Es zählen alle bereinigten Punkte, auch außerhalb der gewählten Cluster.
  Das Tagesgewicht halbiert sich alle 24 Stunden. Die relative Reduktion
  ist `100 × (1 − Abstand neu / Abstand VAG)`. Eine Verschlechterung zeigt
  die Karte als Erhöhung. Ohne Messungen oder bei null Metern Ausgangsabstand
  gibt es keinen relativen Wert. Dieselben Daten fließen in die Berechnung
  des Verlaufs ein. Die Kennzahl beschreibt daher die Übereinstimmung mit
  diesen Messungen und ist keine unabhängige Genauigkeitsprüfung.

## Geschwindigkeit und Ampeln

Die öffentliche Geolines-API enthält keine Profile. Die Karte zeigt die
geschätzte Geschwindigkeit, Abschnittslänge und Fahrzeit sowie Ampeln
mit geschätztem Zeitverlust pro Durchfahrt. Die Fahrzeit `seconds`
enthält keine Ampelwartezeit. Bei fehlender lokaler Schätzung wird
der für die Interpolation verwendete Ersatzwert `fallback_kmh` gekennzeichnet.
Nur bei ausdrücklich gesetztem `LOG_LEVEL=3` liefert der WebService
zusätzlich Messstatistiken, Tempolimits und Details zu Ampelhalten.
Diese Einstellung gilt für alle Besucher der Instanz. Nur auf einer
nicht öffentlichen Debug-Instanz aktivieren. Der tägliche Builder und
die interne Live-Interpolation arbeiten unabhängig davon.

Die Ebene **Geschwindigkeit** färbt die geschätzte lokale Fahrgeschwindigkeit.
Zum Vergleich der Richtungen eine Richtung einzeln auswählen. Im Debug-Modus zeigt
ein Klick zusätzlich das numerische OSM-Tempolimit, die Zahl der Fahrten mit einem
überlappenden Messintervall und die Zahl der Fahrten mit einem Messpunkt im
Abschnitt. Beispiel für die Kreuzung Altenfurter Straße und Von-Soden-Straße
ist `/linienverlauf?line=57&speed=1&center=11.17399,49.40641`.

* Für das Zeitprofil werden die ursprünglichen Meldungen vor dem Entfernen
  der Standzeiten verwendet. Es zählen verknüpfte Zeitstempel im Abstand
  von 4 bis 70 Sekunden und bis zu 25 m Abstand zur Strecke. Die Messung
  muss vorwärts auf demselben Haltestellenpaar liegen. Gemeldete Halte,
  Sprünge über 650 m und Geschwindigkeiten außerhalb 3 bis 100 km/h entfallen.
  Wiederholt eine Meldung nach unterbrochener Zeitverknüpfung exakt die
  vorige Position, entfällt das folgende Tempo-Intervall. Der neue Zeitstempel
  kann die tatsächliche Dauer der Bewegung unterschätzen.
* `profile.sections` referenziert mit `from` und `to` die Stützpunkte der
  Route. Die Abschnitte enden ab etwa 30 m, bei Tempowechseln oder Ampeln.
  Die Debug-Ansicht zeigt Minimum, gewichteten Mittelwert, Median, P90 und P99
  der überlappenden Intervallgeschwindigkeiten in km/h. P99 ist der kleinste
  Wert, bei dem mindestens 99 % des Tagesgewichts erreicht sind. Bei wenigen
  Messungen kann er dem Maximum entsprechen. Das interne Profil enthält zusätzlich zu
  `speed.p99` weiterhin `speed.max`. Bei Ampelhaltezeiten bleibt das Maximum sichtbar.
  Diese Werte beschreiben längere Messstrecken und können über dem lokalen
  Tempolimit liegen.
* `fitted` ist die lokale Schätzung ab drei Fahrten. Für jedes Intervall
  wird die Summe der zurückgelegten Teilstrecken mal Sekunden pro Meter an
  die gemessene Zeit angepasst. Überlappungen vieler Fahrten liefern damit
  zusätzliche räumliche Information. Bei wenigen lokalen Messpunkten stützt
  sich die Schätzung stärker auf den Median. Der Schätzer begrenzt Spitzen
  anhand des 90. Perzentils und des OSM-Limits. Bei identischen Messlücken
  über alle Fahrten ist der Verlauf innerhalb der Lücke nicht eindeutig.
* `profile.signals` enthält die befahrenen OSM-Ampelknoten. `wait` beschreibt
  beobachtete Standzeiten in Sekunden bei weniger als 8 m Bewegung in der
  Nähe der Ampel und anschließender Durchfahrt. Gemeldete Haltestellen und
  wiederholt beobachtete Haltepositionen werden ausgespart. Ab drei Halten
  und zehn Durchfahrten zählt die über alle Durchfahrten gewichtete Standzeit.
* Zusätzlich vergleicht der Builder Intervalle über genau eine Ampel mit
  Messungen auf den gleichen Teilstrecken ohne Ampelquerung. Mindestens
  20 Vergleichsfahrten, 80 % Abdeckung durch Kontrollmessungen und ein
  mittlerer Zeitverlust ab 3 s bei einem Median ab 1 s sind erforderlich.
  `crossing_delay` wird bei der Anpassung der Fahrzeiten berücksichtigt.
  `expected_seconds` kombiniert beide Beiträge, sofern verfügbar. Bei
  fehlender Evidenz bleibt der Wert offen. Stau und Abbiegen können zum
  Zeitverlust beitragen. Die tatsächliche Ampelphase ist unbekannt.

Die Live-Schätzung nutzt `curve` als Folge von Streckenanteil und kumulierter
Zeit in Sekunden. Zeitstufen bei gleichem Streckenanteil modellieren Wartezeiten.
Das Zeitprofil zwischen den beiden projizierten Halten wird proportional auf
die aktuelle Fahrtdauer skaliert. Für Abschnitte ohne Schätzung dient der
längengewichtete Median des Verlaufs als Ersatz. Ohne nutzbares Profil bleibt
die bisherige lineare Interpolation erhalten.

### Äste in der PULS-Livemap

Der Builder schreibt die beobachteten Betriebstage je Ast auch in die
interne `routes.json`. Beim Laden verbindet der WebService den Ast mit
dem Hauptverlauf derselben Richtung. Er verwendet nur die Enden des Astes
mit höchstens 15 m Abstand zur Hauptstrecke. Bei zwei Anschlüssen ersetzt
der Ast das dazwischenliegende Stück. Die kurze Fahrt bleibt separat
verfügbar. Die Teilprofile einschließlich Ampelwartezeiten werden vor der
Skalierung auf die gemeldete Fahrtdauer zusammengefügt. Fehlt nur für
einen Teil das Profil, rechnet dieser Teil mit 25 km/h.

Für die Auswahl zählen die Reihenfolge und der Abstand der aktuellen
und nächsten Haltestelle sowie die beiden benachbarten Halte aus dem
tatsächlichen Fahrtverlauf. Der FahrtenProcessor speichert deren Kennungen
intern in Redis. Betriebstag und Wochentag geben bei ähnlich gut passenden
Wegen den Ausschlag. Maßgeblich ist der Betriebstag der Fahrt, auch nach
Mitternacht. Bei fehlenden Tagesdaten bleiben die Halte ausschlaggebend.
Die Grenze von 180 m Abstand pro Halt steigt bei Linien mit Ästen auf
225 m, wenn der andere Halt und ein weiterer Nachbar in Fahrtrichtung
jeweils höchstens 45 m vom Weg entfernt liegen.

Für die Umstellung den Rust-Worker neu bauen, den Tagesstand neu erstellen
und FahrtenProcessor sowie WebService mit dem neuen Code starten. Bestehende
Redis-Einträge erhalten die Nachbarhalte bei der nächsten Aktualisierung.

## Einfluss prüfen

Linie und Richtung wählen, die Ebenen einzeln einblenden und einen
Cluster anklicken. Die Pfeiltasten im Bedienfeld wechseln den Cluster.
Türkis markiert die direkt beeinflussten Segmente, violette Ringe die
eingeflossenen Positionen. Die gestrichelte Verbindung zeigt den kürzesten
Abstand zur VAG-Geometrie. Die Streuung ist der gewichtete quadratische
Mittelwert der Abstände zum Zentrum in Metern. Unter **Gewichtung** zeigt
die Karte die Anteile pro Tag und pro Fahrt am Clusterzentrum. Eine Meldung
trägt ihren Tagesfaktor geteilt durch die Summe aller Faktoren im Cluster bei.

Die Kartendaten enthalten `comparison`, `original`, `routes` und
`directions.H` bzw. `directions.R`. Jeder Eintrag in `gps` enthält
`[[Längengrad, Breitengrad], Clusterindex, Alter]`. Der Index ist nullbasiert,
`null` bedeutet keine Zuordnung. Das Alter zählt volle 24-Stunden-Intervalle
und verweist auf den Faktor in `day_weights`. `clusters` enthält Zentrum, VAG-Projektion,
Abweichung, Streuung, Fahrtenzahl, aktuelle Stimmen und Entscheidung.
`matched` zeigt den zugeordneten Stützpunkt nach dem Straßenabgleich.
Bei `reason: "corridor"` bestätigt der Cluster eine Verbindung zwischen den
beiden Clusterindizes in `corridor`. Die Karte hebt diesen Weg beim Anklicken
hervor. Der Cluster selbst bestimmt keinen Stützpunkt.
Die Antwort enthält keine Fahrzeug- oder Fahrtkennungen.

## Tests

```sh
cargo test --manifest-path line-builder/Cargo.toml --locked
cd WebService
node --test tests/line_shapes.test.js
```
