const test = require('node:test');
const assert = require('node:assert/strict');
const { up } = require('./migrations/006_retire_livegps_observations');

function fixture({ exists = 1, active = 0, missing = 0, unmatched = 0, after = 10 } = {}) {
    const commands = [];
    const replies = [[{ result: exists }], [{ active, n: '10', last: 't' }], [{ n: missing }],
        [{ n: unmatched }], [{ n: String(after), last: 't' }]];
    const ch = {
        query: async () => ({ json: async () => replies.shift() }),
        command: async ({query}) => commands.push(query),
    };
    return { commands, ch };
}

test('retire only the verified legacy table, tolerate retries', async () => {
    const db = fixture();
    await up(db.ch);
    assert.deepEqual(db.commands, ['DROP TABLE IF EXISTS livegps_observations']);
    const absent = fixture({ exists: 0 });
    await up(absent.ch);
    assert.deepEqual(absent.commands, []);
});

test('legacy GPS data remains if active, incomplete or changed during verification', async () => {
    for (const options of [{ active: 1 }, { missing: 1 }, { unmatched: 1 }, { after: 11 }]) {
        const db = fixture(options);
        await assert.rejects(up(db.ch));
        assert.deepEqual(db.commands, []);
    }
});
