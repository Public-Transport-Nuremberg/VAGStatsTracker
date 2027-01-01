mod geometry;
mod osm;
mod profile;
mod reconstruction;

use anyhow::{ensure, Context, Result};
use geometry::Point;
use reconstruction::{build, Mode, Observation, Trips};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs::File;
use std::io::{self, BufRead, BufWriter, Write};
use std::path::Path;

#[derive(Deserialize)]
struct Header {
    originals: BTreeMap<String, Vec<Vec<Point>>>,
    as_of: u32,
}

fn save(path: &Path, value: &impl serde::Serialize) -> Result<()> {
    let mut out = BufWriter::new(File::create(path)?);
    serde_json::to_writer(&mut out, value)?;
    out.flush()?;
    Ok(())
}

fn main() -> Result<()> {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--version")
    {
        println!("line-builder {}", env!("CARGO_PKG_VERSION"));
        return Ok(());
    }
    let folder = std::env::args_os()
        .nth(1)
        .context("missing output directory")?;
    let folder = Path::new(&folder);
    let osm_file = std::env::args_os().nth(2).context("missing OSM PBF file")?;
    let (roads, tracks) = osm::Network::load(Path::new(&osm_file))?;
    let mut input = io::stdin().lock();
    let mut row = String::new();
    input.read_line(&mut row)?;
    let Header { originals, as_of } = serde_json::from_str(&row)?;
    let mut archive = BTreeMap::<String, BTreeMap<String, Trips>>::new();
    let mut count = 0;
    loop {
        row.clear();
        if input.read_line(&mut row)? == 0 {
            break;
        }
        let fields: Vec<_> = row.trim_end().split('\t').collect();
        let [line, direction, journey, time, lon, lat, at_stop, current_stop, next_stop, previous, station, day] =
            fields.as_slice()
        else {
            anyhow::bail!("unexpected archive row after {count} observations")
        };
        ensure!(
            matches!(*direction, "H" | "R") && originals.contains_key(*line),
            "unknown line or direction"
        );
        let p = Point(lon.parse()?, lat.parse()?);
        ensure!(p.local(), "invalid observation");
        let trips = archive
            .entry((*line).to_owned())
            .or_default()
            .entry((*direction).to_owned())
            .or_default();
        trips
            .entry(journey.parse()?)
            .or_default()
            .push(Observation {
                p,
                time: time.parse()?,
                at_stop: *at_stop == "1",
                current_stop: current_stop.parse()?,
                next_stop: next_stop.parse()?,
                next_station: station.parse()?,
                service_day: day.parse()?,
                previous: previous.parse()?,
            });
        count += 1;
    }
    ensure!(count > 0, "empty GPS archive, keeping previous snapshot");
    let mut routes = BTreeMap::new();
    for (line, original) in originals {
        ensure!(
            line.len() <= 12 && !line.is_empty() && line.bytes().all(|c| c.is_ascii_alphanumeric()),
            "invalid line name"
        );
        ensure!(
            original
                .iter()
                .all(|part| part.len() >= 2 && part.iter().all(|p| p.local())),
            "invalid VAG geometry for {line}"
        );
        let mode = Mode::for_line(&line);
        let result = build(
            mode,
            original,
            archive.remove(&line).unwrap_or_default(),
            as_of,
            match mode {
                Mode::Tram => Some(&tracks),
                Mode::Bus => Some(&roads),
                Mode::UBahn => None,
            },
        );
        if result.routes.is_empty() && result.directions.is_empty() {
            continue;
        }
        save(&folder.join(format!("{line}.json")), &result)?;
        routes.insert(
            line,
            serde_json::json!({ "mode":mode, "parts":result.routes.iter().map(|r| r.summary()).collect::<Vec<_>>() }),
        );
    }
    save(&folder.join("routes.json"), &routes)?;
    eprintln!("{} lines, {count} GPS observations", routes.len());
    Ok(())
}
