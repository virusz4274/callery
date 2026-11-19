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

function checkBoundary(entries: string[], runtimeOnly = false, deferred: Record<string, readonly string[]> = {}) {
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
        const runtime = runtimeOnly ? ts.transpileModule(source, { fileName: filename,
            compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true } }).outputText : source;
        const imports = ts.preProcessFile(runtime, true, true).importedFiles;
        const deferredHere = deferred[path.relative(root, filename)] ?? [];
        const staticDeps = deferredHere.length ? staticModuleSpecifiers(filename, runtime) : [];
        for (const { fileName: specifier } of imports) {
            if (deferredHere.includes(specifier) && !staticDeps.includes(specifier)) continue;
            assert.ok(specifier !== 'stripe' && !specifier.startsWith('stripe/'), [...trace, specifier].join(' → '));
            const dependency = ts.resolveModuleName(specifier, filename, options, ts.sys, cache).resolvedModule;
            if (!dependency || dependency.isExternalLibraryImport || !existsSync(dependency.resolvedFileName)) continue;
            const target = dependency.resolvedFileName;
            const stripe = target === `${stripeDirectory}.ts` || target.startsWith(`${stripeDirectory}${path.sep}`);
            const adapter = target.startsWith(`${providerDirectory}${path.sep}`) && target !== providerContract;
            assert.ok(!stripe && !adapter, [...trace, path.relative(root, target)].join(' → '));
            visit(target, trace);
        }
    }

    for (const entry of entries) visit(entry, []);
}

function staticModuleSpecifiers(filename: string, source: string): string[] {
    return ts.createSourceFile(filename, source, ts.ScriptTarget.Latest).statements.flatMap(statement => {
        if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
        const specifier = statement.moduleSpecifier;
        return specifier && ts.isStringLiteral(specifier) ? [specifier.text] : [];
    });
}

test('shared billing and execution modules do not depend on a payment adapter', () => {
    const entries = readdirSync(billing, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts'))
        .map(entry => path.join(billing, entry.name));
    checkBoundary([...entries, providerContract, path.join(root, 'src/lib/transcription/execution-policy.ts')]);
});

test('local accounting and history services run without loading payment adapters', () => {
    const services = ['account-ledger', 'account-indexes', 'local-usage-ledger', 'local-audio-settlement', 'erased-usage-delivery',
        'customer-history', 'usage-statement', 'local-wallet-checkout'];
    // The reused account document includes read-only type references to historical Stripe snapshots.
    checkBoundary(services.map(service => path.join(root, 'src/lib/billing-runtime', `${service}.ts`)), true);
});

test('shared billing handlers load Stripe compatibility code through explicit branches', () => {
    const handlers = ['billing-status', 'invoices', 'portal', 'usage-topup', 'plan-change-preview', 'plan-change', 'plan-change-status'];
    const entries = [...handlers.map(handler => `src/app/api/billing/_handlers/${handler}.ts`),
        'src/app/api/cron/process-usage/route.ts', 'src/app/actions/plans.ts',
        'src/lib/transcription/manual.ts', 'src/lib/transcription/completion.ts', 'src/lib/search/reindex.ts',
        'src/app/api/webhooks/soniox/route.ts', 'src/app/api/webhooks/elevenlabs/route.ts',
        'src/lib/integrations/accounting.ts', 'src/lib/integrations/uploads.ts'];
    for (const entry of entries) {
        const filename = path.join(root, entry);
        for (const specifier of staticModuleSpecifiers(filename, readFileSync(filename, 'utf8'))) {
            assert.doesNotMatch(specifier, /(?:^|\/)stripe(?:[-/]|$)/, `${entry}: ${specifier}`);
        }
    }
});

test('billing maintenance loads historical settlement only from designated runtime branches', () => {
    const runtime = 'src/lib/billing-runtime';
    const workers = ['billing-maintenance', 'archive-recovery', 'local-billing-recovery', 'repair-transcription-receipts', 'historical-usage', 'reconciliation', 'customer-billing-alerts'];
    checkBoundary(workers.map(worker => path.join(root, runtime, `${worker}.ts`)), true, {
        [`${runtime}/historical-usage.ts`]: ['@/lib/stripe/usage', '@/lib/stripe/provider-costs'],
        [`${runtime}/transcription-receipt.ts`]: ['@/lib/stripe/transcription-accounting', '@/lib/stripe/legacy-processing-budget'],
        [`${runtime}/fulfillment.ts`]: ['./migration-handoff'],
        [`${runtime}/service-coverage.ts`]: ['@/lib/stripe/ledger'],
        'src/lib/export-processor/policy.ts': ['@/lib/stripe/ledger', '@/lib/stripe/legacy-operator-costs'],
    });
});
