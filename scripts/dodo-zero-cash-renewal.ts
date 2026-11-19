import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { externalReference, PaymentProviderError } from '../src/lib/billing/providers/contract';

const usage = 'Usage: pnpm exec tsx scripts/dodo-zero-cash-renewal.ts --subject ACCOUNT --merchant BUSINESS --invoice INVOICE [--environment test|live]';

async function main() {
    const { values } = parseArgs({ options: {
        subject: { type: 'string' }, merchant: { type: 'string' }, invoice: { type: 'string' },
        environment: { type: 'string', default: 'test' }, help: { type: 'boolean' },
    } });
    if (values.help) return console.log(usage);
    const subject = values.subject?.trim();
    const { merchant, invoice, environment } = values;
    if (!subject || !merchant || !invoice || !/^[\w-]{1,200}$/.test(merchant) || !/^[\w-]{1,200}$/.test(invoice)
        || (environment !== 'test' && environment !== 'live')) {
        console.error(usage);
        process.exitCode = 1;
        return;
    }
    const mongo = process.env.MONGODB_URI;
    if (!mongo) throw new PaymentProviderError('invalid_request', 'An explicit MongoDB URI is required.');
    registerHooks({ resolve(specifier, context, next) {
        return specifier === 'server-only' ? { url: 'data:text/javascript,export {}', shortCircuit: true } : next(specifier, context);
    } });
    const { createDodoSettlementAdapter } = await import('../src/lib/billing-runtime/provider-resolver');
    const { reviewZeroCashRenewal } = await import('../src/lib/billing-runtime/zero-cash-renewal-review');
    const scope = { provider: 'dodo', merchantAccount: merchant, environment } as const;
    const adapter = createDodoSettlementAdapter(process.env, scope);
    const client = await MongoClient.connect(mongo);
    try {
        console.log(JSON.stringify(await reviewZeroCashRenewal(client.db(), adapter, subject, externalReference(scope, 'invoice', invoice))));
    } finally { await client.close(); }
}

main().catch(error => {
    console.error(error instanceof PaymentProviderError ? error.message : 'The renewal invoice could not be inspected.');
    process.exitCode = 1;
});
