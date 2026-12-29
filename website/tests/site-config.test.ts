import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const config = pathToFileURL(fileURLToPath(new URL('../src/lib/site.ts', import.meta.url))).href;
const script = `await import(${JSON.stringify(config)})`;
const printConfig = `const {siteConfig}=await import(${JSON.stringify(config)}); console.log(JSON.stringify(siteConfig))`;

function readConfig(environment: Record<string, string> = {}): { launchStage: string; indexable: boolean; playStoreUrl?: string } {
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', printConfig], {
        env: { PATH: process.env.PATH, ...environment }, encoding: 'utf8', stdio: 'pipe',
    }));
}

test('local development defaults to a non-indexable open site and accepts both supported stages', () => {
    assert.equal(readConfig().launchStage, 'open');
    assert.equal(readConfig().indexable, false);
    assert.equal(readConfig({ SITE_LAUNCH_STAGE: 'coming-soon' }).launchStage, 'coming-soon');
    assert.equal(readConfig({ SITE_LAUNCH_STAGE: 'open' }).launchStage, 'open');
    for (const stage of ['preview', 'OPEN', 'true', '']) {
        assert.throws(() => readConfig({ SITE_LAUNCH_STAGE: stage }), /Command failed/);
    }
});

test('Pages previews remain non-indexable in either launch state', () => {
    for (const stage of ['coming-soon', 'open']) {
        const environment = {
            SITE_LAUNCH_STAGE: stage, SITE_INDEXABLE: 'true', CF_PAGES: '1', CF_PAGES_BRANCH: 'feature-launch',
            SITE_URL: 'https://www.fixture-callery.com', PUBLIC_APP_URL: 'https://app.fixture-callery.com',
        };
        assert.equal(readConfig(environment).indexable, false);
        assert.equal(readConfig({ ...environment, CF_PAGES_BRANCH: 'main' }).indexable, true);
    }
});

test('indexed website configuration rejects placeholder, private, and malformed origins', () => {
    for (const origin of ['https://callery.example', 'https://www.example.com', 'https://[::1]', 'https://172.16.0.1',
        'https://169.254.1.2', 'http://www.fixture-callery.com', 'https://user:password@www.fixture-callery.com', 'https://www.fixture-callery.com/path']) {
        assert.throws(() => execFileSync(process.execPath, ['--input-type=module', '-e', script], {
            env: { PATH: process.env.PATH, SITE_URL: origin, PUBLIC_APP_URL: 'https://app.fixture-callery.com', SITE_INDEXABLE: 'true' },
            stdio: 'pipe',
        }), /Command failed/);
    }
});

test('Android installation links are optional, open-stage only and confined to Google Play', () => {
    const url = 'https://play.google.com/store/apps/details?id=com.example.fixture';
    assert.equal(readConfig().playStoreUrl, undefined);
    assert.equal(readConfig({ SITE_GOOGLE_PLAY_URL: url }).playStoreUrl, url);
    assert.equal(readConfig({ SITE_GOOGLE_PLAY_URL: url, SITE_LAUNCH_STAGE: 'coming-soon' }).playStoreUrl, undefined);
    for (const invalid of [url.replace('play.google.com', 'example.com'), url + '&other=value', url.replace('https:', 'http:')]) {
        assert.throws(() => readConfig({ SITE_GOOGLE_PLAY_URL: invalid }));
    }
});
