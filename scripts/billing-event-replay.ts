import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { PaymentProviderError } from '../src/lib/billing/providers/contract';

const usage = `Usage: pnpm exec tsx scripts/billing-event-replay.ts MODE --provider PROVIDER --merchant MERCHANT --environment test|live

report [--row SHA256] [--partition PARTITION] [--minimum-age-minutes 60] [--limit 40]
requeue --row SHA256 --expected-review SHA256 --operator ID --case CASE --confirm [--partition PARTITION]

Set MONGODB_URI in this process to select the inbox. The default partition is signed webhooks.
Requeue records the operator's decision. Normal reconciliation processes the event.`;

async function main() {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        provider: { type: 'string' }, merchant: { type: 'string' }, environment: { type: 'string' },
        row: { type: 'string' }, partition: { type: 'string' }, 'minimum-age-minutes': { type: 'string' }, limit: { type: 'string' },
        'expected-review': { type: 'string' }, operator: { type: 'string' }, case: { type: 'string' },
        confirm: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) return console.log(usage);
    const [mode] = positionals;
    const { provider, merchant, environment, partition, row, operator } = values;
    const expectedReview = values['expected-review'], caseId = values.case;
    if (positionals.length !== 1 || (mode !== 'report' && mode !== 'requeue') || !provider || !merchant
        || (environment !== 'test' && environment !== 'live')
        || (mode === 'requeue' && (!row || !expectedReview || !operator || !caseId || !values.confirm))) {
        console.error(usage);
        process.exitCode = 1;
        return;
    }
    const uri = process.env.MONGODB_URI;
    if (!uri) throw new PaymentProviderError('invalid_request', 'An explicit MongoDB URI is required.');
    registerHooks({ resolve(specifier, context, next) {
        return specifier === 'server-only' ? { url: 'data:text/javascript,export {}', shortCircuit: true } : next(specifier, context);
    } });
    const { reportStuckProviderEvents, requeueReviewedProviderEvent } = await import('../src/lib/billing/provider-events');
    const scope = { provider, merchantAccount: merchant, environment, discoveryPartition: partition } as const;
    const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 5_000 });
    try {
        const db = client.db();
        if (mode === 'report') {
            const rows = await reportStuckProviderEvents(db, scope, { rowId: row,
                ...(values['minimum-age-minutes'] !== undefined ? { minimumAgeMinutes: Number(values['minimum-age-minutes']) } : {}),
                ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}) });
            console.log(JSON.stringify({ rows }));
            return;
        }
        const requeued = await requeueReviewedProviderEvent(db, scope, { rowId: row!, expectedReview: expectedReview!, operator: operator!, caseId: caseId! });
        console.log(JSON.stringify({ requeued }));
        if (!requeued) process.exitCode = 1;
    } finally { await client.close(); }
}

main().catch(error => {
    console.error(error instanceof PaymentProviderError ? error.message : 'The webhook inbox operation could not be completed.');
    process.exitCode = 1;
});
