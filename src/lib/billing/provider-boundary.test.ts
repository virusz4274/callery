import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const billing = path.join(root, 'src/lib/billing');
const providerDirectory = path.join(billing, 'providers');
const providerContract = path.join(providerDirectory, 'contract.ts');
const stripeDirectory = path.join(root, 'src/lib/stripe');

function checkBoundary(entries: string[], allowProviderAdapters = false) {
    const configPath = path.join(root, 'tsconfig.json');
    const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
    assert.equal(error, undefined);
    const { options } = ts.parseJsonConfigFileContent(config, ts.sys, root);
    const cache = ts.createModuleResolutionCache(root, filename => filename, options);
    const visited = new Set<string>();

    function visit(filename: string, chain: string[]) {
        if (visited.has(filename)) return;
        visited.add(filename);
        const trace = [...chain, path.relative(root, filename)];
        const source = readFileSync(filename, 'utf8');
        const imports = ts.preProcessFile(source, true, true).importedFiles;
        for (const { fileName: specifier } of imports) {
            assert.ok(specifier !== 'stripe' && !specifier.startsWith('stripe/'), [...trace, specifier].join(' → '));
            const dependency = ts.resolveModuleName(specifier, filename, options, ts.sys, cache).resolvedModule;
            if (!dependency || dependency.isExternalLibraryImport || !existsSync(dependency.resolvedFileName)) continue;
            const target = dependency.resolvedFileName;
            const stripe = target === `${stripeDirectory}.ts` || target.startsWith(`${stripeDirectory}${path.sep}`);
            const adapter = target.startsWith(`${providerDirectory}${path.sep}`) && target !== providerContract;
            assert.ok(!stripe && (allowProviderAdapters || !adapter), [...trace, path.relative(root, target)].join(' → '));
            visit(target, trace);
        }
    }

    for (const entry of entries) visit(entry, []);
}

test('shared billing and execution modules do not depend on a payment adapter', () => {
    const entries = readdirSync(billing, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts'))
        .map(entry => path.join(billing, entry.name));
    checkBoundary([...entries, providerContract, path.join(root, 'src/lib/transcription/execution-policy.ts')]);
});

test('billing operations and history have no dependency on a payment adapter', () => {
    const services = ['account-ledger', 'account-indexes', 'local-usage-ledger', 'local-audio-settlement',
        'erased-usage-delivery', 'customer-history', 'usage-statement'];
    checkBoundary(services.map(service => path.join(root, 'src/lib/billing-runtime', `${service}.ts`)));
});

test('checkout, settlement, and the worker load no retired payment runtime', () => {
    const entries = [
        'src/app/api/billing/checkout/route.ts',
        'src/app/api/billing/webhooks/dodo/route.ts',
        'src/app/api/cron/process-usage/route.ts',
        'src/app/actions/plans.ts',
        'src/lib/transcription/manual.ts',
        'src/lib/db/delete-user-data.ts',
        'worker/index.ts',
    ];
    checkBoundary(entries.map(entry => path.join(root, entry)), true);
});
