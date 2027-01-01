const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const execFile = require('node:util').promisify(require('node:child_process').execFile);

const repo = 'Public-Transport-Nuremberg/VAGStatsTracker';
const root = path.resolve(__dirname, '../../../line-builder');
const stableTag = /^line-builder-v(\d+)\.(\d+)\.(\d+)$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const compareTags = (a, b) => a.localeCompare(b, 'en', { numeric: true });

async function download(url, limit) {
    const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status} for ${url}`);
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw new Error('GitHub response exceeds size limit');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

async function latestRelease(file) {
    // The repository also publishes the unrelated vgn-router.
    const url = `https://api.github.com/repos/${repo}/releases?per_page=100`;
    const releases = JSON.parse(await download(url, 8 * 1024 * 1024));
    const latest = releases.filter(r => !r.draft && !r.prerelease && stableTag.test(r.tag_name)
        && [file, 'SHA256SUMS'].every(name => r.assets.some(a => a.name === name && a.state === 'uploaded')))
        .sort((a, b) => compareTags(b.tag_name, a.tag_name))[0];
    if (!latest) throw new Error(`No stable line-builder release with ${file} and SHA256SUMS`);
    const asset = latest.assets.find(a => a.name === file);
    return { tag: latest.tag_name, asset: asset.id, digest: asset.digest };
}

async function executable(file) {
    if (!(await fs.stat(file)).isFile()) throw new Error(`Expected a line-builder file at ${file}`);
    try {
        await fs.access(file, fs.constants.X_OK);
    } catch (error) {
        if (error.code === 'EACCES') throw new Error(`Cannot execute ${file}. Check permissions (chmod +x) for the WebService user.`);
        throw error;
    }
    return file;
}

async function localWorker(folder, platform) {
    const name = platform === 'win32' ? 'line-builder.exe' : 'line-builder';
    const manual = path.join(folder, 'bin', name);
    try {
        return await executable(manual);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    return executable(path.join(folder, 'target/release', name));
}

async function cachedWorker(dir) {
    try {
        const info = JSON.parse(await fs.readFile(path.join(dir, 'current.json'), 'utf8'));
        if (!stableTag.test(info.tag) || !/^[a-f0-9]{64}$/.test(info.hash)) return null;
        const binary = path.join(dir, 'line-builder-' + info.hash);
        if (sha256(await fs.readFile(binary)) !== info.hash) return null;
        return { ...info, binary: await executable(binary) };
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('Cannot use cached line-builder:', error.message);
        return null;
    }
}

async function install(dir, name, release) {
    const file = name + '.tar.gz';
    const url = `https://github.com/${repo}/releases/download/${release.tag}`;
    const sums = (await download(url + '/SHA256SUMS', 65536)).toString('utf8');
    const matches = sums.split(/\r?\n/).filter(line => line.slice(64) === '  ' + file);
    if (matches.length !== 1) throw new Error(`Missing or ambiguous checksum for ${file}`);
    const archive = await download(url + '/' + file, 32 * 1024 * 1024);
    const digest = sha256(archive);
    if (digest !== matches[0].slice(0, 64) || (release.digest && release.digest !== 'sha256:' + digest)) {
        throw new Error(`SHA-256 mismatch for ${file}`);
    }

    await fs.mkdir(dir, { recursive: true });
    const temp = await fs.mkdtemp(path.join(dir, '.install-'));
    try {
        const source = path.join(temp, file);
        await fs.writeFile(source, archive);
        // Stream only the expected member to stdout. Never let the archive
        // choose paths, ownership, permissions or symlinks on the server.
        const { stdout } = await execFile('tar', ['-xOzf', source, '--', name + '/line-builder'],
            { encoding: 'buffer', timeout: 30000, maxBuffer: 64 * 1024 * 1024 });
        const candidate = path.join(temp, 'line-builder');
        await fs.writeFile(candidate, stdout, { mode: 0o755 });
        const version = await execFile(candidate, ['--version'], { env: {}, timeout: 10000 });
        if (!version.stdout.startsWith('line-builder ')) throw new Error('Unexpected line-builder version output');

        const hash = sha256(stdout);
        const binary = path.join(dir, 'line-builder-' + hash);
        const manifest = path.join(temp, 'current.json');
        await fs.writeFile(manifest, JSON.stringify({ ...release, hash }));
        await fs.rename(candidate, binary);
        await fs.rename(manifest, path.join(dir, 'current.json'));
        console.error(`Installed ${release.tag} (${name})`);
        return binary;
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}

async function ensureWorker({ platform = process.platform, arch = process.arch, folder = root } = {}) {
    if (process.env.LINE_SHAPE_BIN) return executable(path.resolve(process.env.LINE_SHAPE_BIN));
    const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch];
    if (platform !== 'linux' || !cpu) return localWorker(folder, platform);

    const name = 'line-builder-linux-' + cpu;
    const dir = path.join(folder, 'bin', 'linux-' + cpu);
    const cached = await cachedWorker(dir);
    if (process.env.LINE_SHAPE_AUTO_UPDATE === 'false') return cached?.binary ?? localWorker(folder, platform);
    try {
        const release = await latestRelease(name + '.tar.gz');
        if (cached && (compareTags(cached.tag, release.tag) > 0
            || (cached.tag === release.tag && cached.asset === release.asset))) return cached.binary;
        return await install(dir, name, release);
    } catch (error) {
        const fallback = cached?.binary ?? await localWorker(folder, platform).catch(localError => {
            if (localError.code !== 'ENOENT') throw localError;
            throw new Error(`${error.message}. Publish a stable release or install an executable at ${path.join(folder, 'bin', 'line-builder')}.`);
        });
        console.warn(`Line-builder update failed, using ${cached?.tag ?? fallback}: ${error.message}`);
        return fallback;
    }
}

module.exports = { ensureWorker };
