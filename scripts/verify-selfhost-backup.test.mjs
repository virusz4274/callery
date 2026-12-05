import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./verify-selfhost-backup.mjs', import.meta.url));

test('backup verification detects changes to archive bytes and object keys without exposing names', async t => {
    const root = await mkdtemp(join(tmpdir(), 'callery-backup-fixture-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const mongo = join(root, 'archive.gz');
    const bucket = join(root, 'mirror');
    const config = join(root, 'config.encrypted');
    const manifest = join(root, 'manifest.json');
    const object = join(bucket, 'fixture', 'synthetic-object.wav');
    await mkdir(join(bucket, 'fixture'), { recursive: true });
    await writeFile(mongo, 'synthetic database bytes');
    await writeFile(config, 'synthetic encrypted configuration bytes');
    await writeFile(object, 'synthetic recording bytes');

    const run = (command, manifestPath = manifest) => spawnSync(process.execPath, [script, command,
        '--mongo', mongo, '--bucket', bucket, '--config', config, '--manifest', manifestPath], { encoding: 'utf8' });
    const created = run('create');
    assert.equal(created.status, 0, created.stderr);
    const contents = await readFile(manifest, 'utf8');
    assert.match(contents, /"objects": 1/);
    assert.doesNotMatch(contents, /synthetic-object|configuration bytes|archive\.gz/);
    const verified = run('verify');
    assert.equal(verified.status, 0, verified.stderr);
    assert.match(verified.stdout, /Bucket objects checked: 1/);
    assert.equal(run('create').status, 1);
    assert.equal(await readFile(manifest, 'utf8'), contents);
    assert.match(run('create', join(bucket, 'inside.json')).stderr, /outside the bucket mirror/);

    const moved = join(bucket, 'fixture', 'moved.wav');
    await rename(object, moved);
    assert.match(run('verify').stderr, /failed for bucket/);
    await rename(moved, object);
    await writeFile(mongo, 'modified database bytes');
    await writeFile(config, 'modified encrypted configuration bytes');
    assert.match(run('verify').stderr, /failed for mongo, config/);

    if (process.platform !== 'win32') {
        await symlink(mongo, join(bucket, 'external-link'));
        assert.match(run('verify').stderr, /symbolic link/);
    }
});
