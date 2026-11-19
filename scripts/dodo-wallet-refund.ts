import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { externalReference, PaymentProviderError, type ProviderScope } from '../src/lib/billing/providers/contract';

const usage = `Usage: pnpm exec tsx scripts/dodo-wallet-refund.ts MODE --subject ACCOUNT --merchant BUSINESS --payment PAYMENT

MODE: preview | start | check | release-unsubmitted
Use --partial-minor AMOUNT in any mode to return a portion of a tax-free USD deposit in Test Mode.
start, check and release-unsubmitted require --operation UUID and exactly one of --gross-minor AMOUNT or --partial-minor AMOUNT.
start and release-unsubmitted require --confirm.
Use explicit process configuration for MongoDB and the scoped Dodo connection.
The default environment is test. Returning a whole deposit in live mode requires reviewed operator refund acceptance.`;

async function main() {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        subject: { type: 'string' }, merchant: { type: 'string' }, payment: { type: 'string' }, operation: { type: 'string' },
        'gross-minor': { type: 'string' }, 'partial-minor': { type: 'string' }, environment: { type: 'string', default: 'test' },
        confirm: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    const [mode] = positionals;
    if (values.help) return console.log(usage);
    const partial = values['partial-minor'];
    const gross = Number(partial ?? values['gross-minor']);
    if (positionals.length !== 1 || !['preview', 'start', 'check', 'release-unsubmitted'].includes(mode)
        || !values.subject?.trim() || !values.merchant || !values.payment
        || (values.environment !== 'test' && values.environment !== 'live')
        || (partial !== undefined && (!/^[1-9]\d*$/.test(partial) || !Number.isSafeInteger(gross) || values['gross-minor'] !== undefined
            || values.environment !== 'test'))
        || (mode !== 'preview' && (!values.operation || !Number.isSafeInteger(gross) || gross <= 0))
        || (['start', 'release-unsubmitted'].includes(mode) && !values.confirm)) {
        console.error(usage);
        process.exitCode = 1;
        return;
    }
    const mongo = process.env.MONGODB_URI;
    if (!mongo) throw new PaymentProviderError('invalid_request', 'An explicit MongoDB URI is required.');
    registerHooks({ resolve(specifier, context, next) {
        return specifier === 'server-only' ? { url: 'data:text/javascript,export {}', shortCircuit: true } : next(specifier, context);
    } });
    const refunds = await import('../src/lib/billing-runtime/wallet-refunds');
    const scope: ProviderScope = { provider: 'dodo', environment: values.environment, merchantAccount: values.merchant };
    const payment = externalReference(scope, 'payment', values.payment);
    async function connectDodo(forSubmission = false) {
        const { createDodoSettlementAdapter, createDodoWalletRefundAdapter } = await import('../src/lib/billing-runtime/dodo-config');
        return forSubmission ? createDodoWalletRefundAdapter(process.env, scope) : createDodoSettlementAdapter(process.env, scope);
    }
    const client = await MongoClient.connect(mongo);
    try {
        const db = client.db(), subject = values.subject.trim();
        if (mode === 'preview') return console.log(JSON.stringify(await refunds.previewWalletRefund(db, await connectDodo(), subject, payment,
            partial === undefined ? undefined : gross)));
        const input = { subject, payment, operationId: values.operation!, grossMinor: gross, ...(partial === undefined ? {} : { partial: true as const }) };
        const existing = mode === 'check' ? await refunds.readWalletRefund(db, input) : undefined;
        const result = mode === 'start' ? await refunds.startWalletRefund(db, await connectDodo(true), input)
            : mode === 'release-unsubmitted' ? await refunds.releaseUnsubmittedWalletRefund(db, input)
            : existing?.state === 'submitting' || existing?.state === 'submitted'
                ? await refunds.reconcileWalletRefund(db, await connectDodo(), subject, new Date(), undefined, input.operationId) ?? await refunds.readWalletRefund(db, input)
                : existing;
        console.log(JSON.stringify(result ? { operationId: result.id, state: result.state, grossMinor: result.grossMinor, principalMicros: result.principalMicros } : { state: 'not_found' }));
    } finally { await client.close(); }
}

main().catch(error => {
    console.error(error instanceof PaymentProviderError ? error.message : 'The wallet refund could not be checked. Review the isolated configuration and saved operation.');
    process.exitCode = 1;
});
