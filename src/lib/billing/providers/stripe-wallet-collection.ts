import 'server-only';
import type Stripe from 'stripe';
import { stripeObjectId } from '@/lib/stripe/objects';
import { assertProviderReference, externalReference, PaymentProviderError, type ExternalReference, type Money, type ProviderScope } from './contract';

export interface StripeWalletCollectionIntent {
    operationId: string;
    subject: string;
    customer: ExternalReference<'customer'>;
    amount: Money;
}

/** Legacy Stripe uses inline prices and saved card references before the grant is settled. */
interface StripeWalletCollection {
    startHosted(input: StripeWalletCollectionIntent, params: Stripe.Checkout.SessionCreateParams): Promise<{
        checkout: ExternalReference<'checkout'>; open: boolean; redirectUrl?: string;
    }>;
    chargeSavedMethod(input: StripeWalletCollectionIntent, params: Stripe.PaymentIntentCreateParams): Promise<{
        payment: ExternalReference<'payment'>; succeeded: boolean;
    }>;
}

const invalid = () => new PaymentProviderError('invalid_request', 'The stored Stripe usage-credit payment does not match its authorized terms.');
const uncertain = (reference?: ExternalReference) => new PaymentProviderError('uncertain', 'Stripe could not confirm the usage-credit submission.', reference);

export function stripeLegacyWalletCollection(stripe: Pick<Stripe, 'accounts' | 'customers' | 'checkout' | 'paymentIntents'>,
    scope: ProviderScope, authorize: () => Promise<void>): StripeWalletCollection {
    const live = scope.environment === 'live';

    function validMetadata(input: StripeWalletCollectionIntent, metadata?: Stripe.Metadata | Stripe.MetadataParam | '' | null) {
        return Boolean(metadata && metadata.purpose === 'usage_topup' && metadata.topupAttemptId === input.operationId && metadata.authSubject === input.subject);
    }

    function assertIntent(input: StripeWalletCollectionIntent) {
        assertProviderReference(scope, 'customer', input.customer);
        if (scope.provider !== 'stripe' || !/^acct_[A-Za-z0-9]+$/.test(scope.merchantAccount) || !/^cus_/.test(input.customer.id)
            || !input.operationId || !input.subject || input.amount.currency !== 'USD' || !Number.isSafeInteger(input.amount.amountMinor)
            || input.amount.amountMinor < 500 || input.amount.amountMinor > 100_000) throw invalid();
    }

    async function verifyMerchant(input: StripeWalletCollectionIntent) {
        let account, customer;
        try {
            [account, customer] = await Promise.all([stripe.accounts.retrieve(null), stripe.customers.retrieve(input.customer.id)]);
        } catch {
            throw new PaymentProviderError('preflight_failed', 'Could not verify the published Stripe merchant and customer.');
        }
        if (account.id !== scope.merchantAccount || customer.deleted || customer.id !== input.customer.id
            || customer.livemode !== live || customer.metadata?.authSubject !== input.subject) {
            throw new PaymentProviderError('unsupported', 'The Stripe merchant, customer or mode does not match the published wallet scope.');
        }
    }

    function matchesIntent(input: StripeWalletCollectionIntent, intent?: Stripe.PaymentIntent) {
        return Boolean(intent?.id?.startsWith('pi_') && stripeObjectId(intent.customer) === input.customer.id && intent.livemode === live
            && intent.amount === input.amount.amountMinor && intent.currency === 'usd' && validMetadata(input, intent.metadata));
    }

    return {
        async startHosted(input, params) {
            assertIntent(input);
            const line = params.line_items?.[0];
            if (params.mode !== 'payment' || params.customer !== input.customer.id || params.client_reference_id !== input.subject
                || !validMetadata(input, params.metadata) || !validMetadata(input, params.payment_intent_data?.metadata)
                || params.line_items?.length !== 1 || line?.quantity !== 1 || line.price_data?.currency !== 'usd'
                || line.price_data.unit_amount !== input.amount.amountMinor || !params.success_url || !params.cancel_url) throw invalid();
            await verifyMerchant(input);
            await authorize();
            const session = await stripe.checkout.sessions.create(params, { idempotencyKey: `usage-topup:${input.operationId}` })
                .catch(() => { throw uncertain(); });
            if (!session.id?.startsWith('cs_') || session.mode !== 'payment' || session.livemode !== live
                || stripeObjectId(session.customer) !== input.customer.id || session.client_reference_id !== input.subject || !validMetadata(input, session.metadata)) {
                throw uncertain();
            }
            const checkout = externalReference(scope, 'checkout', session.id), url = session.url && URL.parse(session.url);
            if (session.url && (!url || url.protocol !== 'https:' || url.username || url.password)) throw uncertain(checkout);
            return { checkout, open: session.status === 'open', redirectUrl: session.url ?? undefined };
        },
        async chargeSavedMethod(input, params) {
            assertIntent(input);
            if (params.off_session !== true || params.confirm !== true || !params.payment_method?.trim() || params.customer !== input.customer.id
                || params.amount !== input.amount.amountMinor || params.currency !== 'usd' || !validMetadata(input, params.metadata)) throw invalid();
            await verifyMerchant(input);
            await authorize();
            let intent: Stripe.PaymentIntent;
            try { intent = await stripe.paymentIntents.create(params, { idempotencyKey: `automatic-usage-topup:${input.operationId}` }); }
            catch (error) {
                const failed = (error as { payment_intent?: Stripe.PaymentIntent } | null)?.payment_intent;
                throw uncertain(matchesIntent(input, failed) ? externalReference(scope, 'payment', failed!.id) : undefined);
            }
            if (!matchesIntent(input, intent)) throw uncertain();
            return { payment: externalReference(scope, 'payment', intent.id), succeeded: intent.status === 'succeeded' };
        },
    };
}
