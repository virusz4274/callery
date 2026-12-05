import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const usage = 'Usage: node scripts/verify-selfhost-backup.mjs create|verify --mongo FILE --bucket DIRECTORY --config FILE --manifest FILE';
const digestPattern = /^[a-f\d]{64}$/;

class BackupError extends Error {}

async function hashFile(path) {
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const before = await file.stat({ bigint: true });
        if (!before.isFile()) throw new BackupError('Backup inputs must be regular files.');
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk);
        const after = await file.stat({ bigint: true });
        if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
            throw new BackupError('A backup file changed during verification. Finish copying before running the tool.');
        }
        return { bytes: Number(after.size), sha256: hash.digest('hex') };
    } finally {
        await file.close();
    }
}

async function hashBucket(path) {
    let objects = 0;
    let bytes = 0;
    const hash = createHash('sha256');

    async function walk(directory, prefix) {
        const entries = await readdir(directory, { withFileTypes: true });
        entries.sort((left, right) => {
            if (left.name === right.name) return 0;
            return left.name < right.name ? -1 : 1;
        });
        for (const entry of entries) {
            const entryPath = join(directory, entry.name);
            const objectKey = `${prefix}${entry.name}`;
            if (entry.isDirectory()) await walk(entryPath, `${objectKey}/`);
            else if (entry.isFile()) {
                const file = await hashFile(entryPath);
                hash.update(JSON.stringify([objectKey, file.bytes, file.sha256]) + '\n');
                objects++;
                bytes += file.bytes;
            } else throw new BackupError('The bucket mirror contains a symbolic link or a special file.');
        }
    }

    await walk(path, '');
    return { objects, bytes, sha256: hash.digest('hex') };
}

function inDirectory(directory, path) {
    const remainder = relative(directory, path);
    return remainder === '' || (!isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith(`..${sep}`));
}

async function inputPath(path, type) {
    const info = await lstat(path);
    if (type === 'directory' ? !info.isDirectory() : !info.isFile() || info.size === 0) {
        throw new BackupError(type === 'directory' ? 'The bucket mirror must be a directory.' : 'The archive inputs must be nonempty regular files.');
    }
    return realpath(path);
}

async function readManifest(path) {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 16_384) throw new BackupError('Use a regular backup manifest file.');
    function isFingerprint(value) {
        return value && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && typeof value.sha256 === 'string' && digestPattern.test(value.sha256);
    }
    const manifest = JSON.parse(await readFile(path, 'utf8'));
    if (manifest?.version !== 1 || !isFingerprint(manifest.mongo) || !isFingerprint(manifest.config) || !isFingerprint(manifest.bucket)
        || !Number.isSafeInteger(manifest.bucket.objects) || manifest.bucket.objects < 0) {
        throw new BackupError('The backup manifest has an unsupported format.');
    }
    return manifest;
}

async function main() {
    let args;
    try {
        args = parseArgs({ allowPositionals: true, options: {
            mongo: { type: 'string' }, bucket: { type: 'string' }, config: { type: 'string' },
            manifest: { type: 'string' }, help: { type: 'boolean' },
        } });
    } catch {
        throw new BackupError(usage);
    }
    const { values, positionals } = args;
    const [command] = positionals;
    if (values.help) return console.log(usage);
    if (positionals.length !== 1 || !['create', 'verify'].includes(command) || !values.mongo || !values.bucket || !values.config || !values.manifest) {
        throw new BackupError(usage);
    }

    const mongo = await inputPath(values.mongo, 'file');
    const bucket = await inputPath(values.bucket, 'directory');
    const config = await inputPath(values.config, 'file');
    const absoluteManifest = resolve(values.manifest);
    const manifestPath = join(await realpath(dirname(absoluteManifest)), basename(absoluteManifest));
    if (new Set([mongo, config, manifestPath]).size !== 3 || [mongo, config, manifestPath].some(path => inDirectory(bucket, path))) {
        throw new BackupError('Store the database archive, encrypted configuration and manifest in separate files outside the bucket mirror.');
    }

    if (command === 'create') {
        const manifest = {
            version: 1, createdAt: new Date().toISOString(),
            mongo: await hashFile(mongo), config: await hashFile(config), bucket: await hashBucket(bucket),
        };
        await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        console.log(`Backup manifest created. Bucket objects counted: ${manifest.bucket.objects}.`);
    } else {
        const expected = await readManifest(manifestPath);
        const actual = { mongo: await hashFile(mongo), config: await hashFile(config), bucket: await hashBucket(bucket) };
        const changed = Object.keys(actual).filter(part => actual[part].sha256 !== expected[part].sha256 || actual[part].bytes !== expected[part].bytes
            || (part === 'bucket' && actual.bucket.objects !== expected.bucket.objects));
        if (changed.length) throw new BackupError(`Backup verification failed for ${changed.join(', ')}.`);
        console.log(`Backup verified. Bucket objects checked: ${actual.bucket.objects}.`);
    }
}

main().catch(error => {
    let message = 'Could not access the backup files or manifest. Check the supplied paths and permissions.';
    if (error instanceof BackupError) message = error.message;
    else if (error?.code === 'EEXIST') message = 'The backup manifest already exists. Keep it and choose a new output file.';
    else if (error instanceof SyntaxError) message = 'The backup manifest contains invalid JSON.';
    console.error(message);
    process.exitCode = 1;
});
