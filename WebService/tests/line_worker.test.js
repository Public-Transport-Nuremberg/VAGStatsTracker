const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { ensureWorker } = require('../lib/line_shapes/worker');

async function fixture(t) {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'line-worker-'));
    t.after(() => fs.rm(folder, { recursive: true, force: true }));
    for (const key of ['LINE_SHAPE_BIN', 'LINE_SHAPE_AUTO_UPDATE']) {
        const previous = process.env[key];
        delete process.env[key];
        t.after(() => {
            if (previous !== undefined) process.env[key] = previous;
            else delete process.env[key];
        });
    }
    return { platform: 'linux', arch: 'x64', folder };
}

function release(version, cpu = 'x86_64') {
    return {
        tag_name: 'line-builder-v' + version,
        assets: ['SHA256SUMS', 'line-builder-linux-' + cpu + '.tar.gz']
            .map((name, id) => ({ name, state: 'uploaded', id })),
    };
}

test('explicit binary, local builds and disabled updates do not contact GitHub', async t => {
    const options = await fixture(t);
    const request = t.mock.method(global, 'fetch', () => assert.fail('Unexpected download'));
    process.env.LINE_SHAPE_BIN = process.execPath;
    assert.equal(await ensureWorker(options), process.execPath);
    delete process.env.LINE_SHAPE_BIN;
    const local = path.join(options.folder, 'target/release');
    await fs.mkdir(local, { recursive: true });
    for (const name of ['line-builder.exe', 'line-builder']) {
        await fs.writeFile(path.join(local, name), 'local', { mode: 0o755 });
    }
    assert.equal(await ensureWorker({ ...options, platform: 'win32' }), path.join(local, 'line-builder.exe'));
    process.env.LINE_SHAPE_AUTO_UPDATE = 'false';
    assert.equal(await ensureWorker(options), path.join(local, 'line-builder'));
    assert.equal(request.mock.callCount(), 0);
});

test('a manually installed bin/line-builder works when only a prerelease exists', async t => {
    const options = await fixture(t);
    const manual = path.join(options.folder, 'bin', 'line-builder');
    const request = t.mock.method(global, 'fetch', async () =>
        Response.json([{ ...release('0.0.1'), prerelease: true }]));
    await assert.rejects(ensureWorker(options), error =>
        error.message.includes('No stable line-builder release') && error.message.includes(manual));
    await fs.mkdir(path.dirname(manual));
    await fs.writeFile(manual, 'manual', { mode: 0o755 });
    assert.equal(await ensureWorker(options), manual);
    process.env.LINE_SHAPE_AUTO_UPDATE = 'false';
    assert.equal(await ensureWorker(options), manual);
    assert.equal(request.mock.callCount(), 2);
});

test('a manual Linux worker without execute permission gives an actionable error',
    { skip: process.platform !== 'linux' }, async t => {
        const options = await fixture(t);
        const manual = path.join(options.folder, 'bin', 'line-builder');
        await fs.mkdir(path.dirname(manual));
        await fs.writeFile(manual, 'manual', { mode: 0o644 });
        t.mock.method(global, 'fetch', async () => Response.json([]));
        await assert.rejects(ensureWorker(options), /bin\/line-builder.*chmod \+x/);
    });

test('ARM64 chooses the latest stable worker and rejects a bad checksum before unpacking', async t => {
    const options = await fixture(t);
    const calls = [];
    t.mock.method(global, 'fetch', async url => {
        calls.push(url);
        if (url.startsWith('https://api.github.com/')) return Response.json([
            { ...release('9.9.9', 'aarch64'), tag_name: 'vgn-router-v9.9.9' },
            { ...release('2.0.0', 'aarch64'), prerelease: true },
            { ...release('3.0.0', 'aarch64'), draft: true },
            release('1.11.0'), release('1.9.0', 'aarch64'), release('1.10.0', 'aarch64'),
        ]);
        if (url.endsWith('SHA256SUMS')) return new Response('0'.repeat(64) + '  line-builder-linux-aarch64.tar.gz\n');
        return new Response('bad archive');
    });
    await assert.rejects(ensureWorker({ ...options, arch: 'arm64' }), /SHA-256 mismatch/);
    assert.equal(calls.length, 3);
    assert.ok(calls[2].endsWith('/line-builder-v1.10.0/line-builder-linux-aarch64.tar.gz'));
    assert.deepEqual(await fs.readdir(options.folder), []);
});

test('Linux installs, updates, verifies the cache and survives a broken release or outage',
    { skip: process.platform !== 'linux' }, async t => {
        const options = await fixture(t);
        const name = 'line-builder-linux-x86_64';
        const file = path.join(options.folder, name, 'line-builder');
        await fs.mkdir(path.dirname(file));
        let version, archive, calls = 0;
        async function publish(tag, code = 0) {
            version = tag;
            await fs.writeFile(file, '#!/bin/sh\necho line-builder ' + tag + '\nexit ' + code + '\n');
            archive = execFileSync('tar', ['-czf', '-', name], { cwd: options.folder });
        }
        t.mock.method(global, 'fetch', async url => {
            if (version === null) throw new Error('offline');
            if (url.startsWith('https://api.github.com/')) return Response.json([release(version)]);
            if (url.endsWith('SHA256SUMS')) {
                return new Response(createHash('sha256').update(archive).digest('hex') + '  ' + name + '.tar.gz\n');
            }
            calls++;
            return new Response(archive);
        });
        await publish('0.1.0');
        const first = await ensureWorker(options);
        assert.ok(first.startsWith(path.join(options.folder, 'bin', 'linux-x86_64') + path.sep));
        assert.equal(await ensureWorker(options), first);
        assert.equal(calls, 1);
        await publish('0.2.0');
        const second = await ensureWorker(options);
        assert.notEqual(first, second);
        await publish('0.3.0', 1);
        assert.equal(await ensureWorker(options), second);
        version = null;
        assert.equal(await ensureWorker(options), second);
        await fs.appendFile(second, 'corrupted');
        await assert.rejects(ensureWorker(options), /offline/);
    });
