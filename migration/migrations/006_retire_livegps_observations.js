const { FAHRT_FIELDS, OBSERVATION_FIELDS, fahrtIdSql } = require('./005_split_gps_storage');

const id = '006_retire_livegps_observations';

async function up(ch) {
    const read = async query => (await ch.query({
        query, format: 'JSONEachRow', clickhouse_settings: { max_threads: 3 },
    })).json();
    const [existing] = await read('EXISTS TABLE livegps_observations');
    if (!Number(existing.result)) return;
    const [range] = await read(`SELECT min(fetched_at) AS first, max(fetched_at) AS last,
        count() AS n, max(ingested_at) > now() - INTERVAL 1 HOUR AS active
        FROM livegps_observations FINAL`);
    if (Number(range.active)) throw new Error('Legacy GPS writer recently active. Stop it before retiring the table.');
    if (Number(range.n)) {
        // Compare the migrated values, including nulls, raw payload and the
        // metadata key. Only read the time range of the old observations.
        const fingerprint = fields => 'sipHash128(tuple(' + fields.join(', ') + '))';
        const [missing] = await read(`SELECT count() AS n FROM (
            SELECT DISTINCT ${fahrtIdSql} AS gps_fahrt_id,
                ${fingerprint(FAHRT_FIELDS)} AS meta FROM livegps_observations FINAL
            EXCEPT DISTINCT
            SELECT gps_fahrt_id, ${fingerprint(FAHRT_FIELDS)} AS meta FROM gps_fahrten FINAL
        )`);
        if (Number(missing.n)) throw new Error('Missing migrated GPS metadata');
        const [unmatched] = await read(`SELECT count() AS n FROM (
            SELECT ${fahrtIdSql} AS gps_fahrt_id, ${fingerprint(OBSERVATION_FIELDS)} AS content
            FROM livegps_observations FINAL
            EXCEPT DISTINCT
            SELECT gps_fahrt_id, ${fingerprint(OBSERVATION_FIELDS)} AS content FROM gps_observations FINAL
            WHERE fetched_at BETWEEN (SELECT min(fetched_at) FROM livegps_observations FINAL)
                                 AND (SELECT max(fetched_at) FROM livegps_observations FINAL)
        )`);
        if (Number(unmatched.n)) throw new Error('Missing migrated GPS observations');
    }
    const [check] = await read('SELECT count() AS n, max(fetched_at) AS last FROM livegps_observations FINAL');
    if (check.n !== range.n || check.last !== range.last) throw new Error('Legacy GPS archive changed during verification');
    await ch.command({ query: 'DROP TABLE IF EXISTS livegps_observations' });
}

module.exports = { id, up };
