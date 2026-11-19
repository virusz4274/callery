import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { MongoClient } from 'mongodb';
import { createStripeClient } from '../src/lib/stripe';

const usage = `pnpm exec tsx scripts/settle-retired-stripe-invoice.ts preview|apply --subject ID --authorization ID --merchant STRIPE_ACCOUNT --environment test|live --invoice INVOICE
Apply requires --expected-proof HASH --confirm from a fresh preview.
Set MONGODB_URI and the mode-matched restricted STRIPE_MIGRATION_READ_KEY in the command environment.
Stripe reads verify the original invoice and payments. Apply records evidence in the Callery journal.`;

class SettlementArgumentError extends Error {}

async function main() {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: {
        subject: { type: 'string' }, authorization: { type: 'string' }, merchant: { type: 'string' }, environment: { type: 'string' },
        invoice: { type: 'string' }, 'expected-proof': { type: 'string' }, confirm: { type: 'boolean' }, help: { type: 'boolean' },
    } });
    if (values.help) return console.log(usage);
    const [mode] = positionals;
    const { subject, authorization, merchant, environment, invoice, 'expected-proof': expectedProof, confirm } = values;
    if (positionals.length !== 1 || (mode !== 'preview' && mode !== 'apply') || !subject?.trim() || !authorization || !merchant || !invoice
        || (environment !== 'test' && environment !== 'live')
        || (mode === 'apply' && (!expectedProof || !/^[a-f0-9]{64}$/.test(expectedProof) || !confirm))
        || (mode === 'preview' && (expectedProof || confirm))) throw new SettlementArgumentError(usage);

    const key = process.env.STRIPE_MIGRATION_READ_KEY?.trim(), uri = process.env.MONGODB_URI;
    if (!key?.startsWith(`rk_${environment}_`) || !uri) throw new SettlementArgumentError('Set an explicit MongoDB URI and a restricted Stripe read key for the selected environment.');
    const hook = registerHooks({ resolve(specifier, context, next) {
        return next(specifier, specifier === 'server-only' ? { ...context, conditions: [...context.conditions, 'react-server'] } : context);
    } });
    const service = await import('../src/lib/stripe/retired-invoice-settlement').finally(() => hook.deregister());
    const client = new MongoClient(uri, { readPreference: 'primary', appName: 'Callery retired invoice settlement' });
    try {
        const db = (await client.connect()).db(), stripe = createStripeClient(key);
        const input = { subject: subject.trim(), authorizationId: authorization, merchantAccount: merchant, environment, invoiceId: invoice } as const;
        const result = mode === 'preview' ? await service.previewRetiredInvoiceSettlement(db, stripe, input)
            : await service.applyRetiredInvoiceSettlement(db, stripe, input, expectedProof!);
        const { disposition, currency, dueMinor, settledMinor, refundMinor, prePaymentCreditMinor, postPaymentCreditMinor } = result.evidence;
        console.log(JSON.stringify({ proof: result.proof, disposition, currency, dueMinor, settledMinor, refundMinor, prePaymentCreditMinor,
            postPaymentCreditMinor, ...('pending' in result ? { pending: result.pending } : { reconciled: result.reconciled }) }));
    } catch (error) {
        if (error instanceof service.RetiredInvoiceReviewError) throw new SettlementArgumentError(error.message);
        throw error;
    } finally { await client.close(); }
}

main().catch(error => {
    console.error(error instanceof SettlementArgumentError ? error.message : 'The retired Stripe invoice could not be checked. Review the arguments, read permissions and database access.');
    process.exitCode = 1;
});
