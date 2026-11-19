import 'server-only';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { externalReference, PaymentProviderError, type ExternalReference, type ProviderScope, type SubscriptionSnapshot } from './contract';
import type { ImmediateUpgradeInvoiceTerms, UpgradeInvoiceCapability, UpgradeInvoiceObservation } from '../upgrade-invoice';

const id = z.string().min(1).max(200).regex(/^[\w-]+$/);
const timestamp = z.iso.datetime({ offset: true });
const minor = z.number().int().min(0).max(2_147_483_647);
const checkoutPage = z.object({ hosted_url: z.string(), expires_at: timestamp });
const invoiceRow = z.object({
    invoice_id: id, business_id: id, customer: z.object({ customer_id: id }), metadata: z.record(z.string(), z.string()),
    row_version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    status: z.enum(['draft', 'open', 'past_due', 'paid', 'void', 'uncollectable']),
    billing_mode: z.enum(['invoice_led', 'normal']), frequency: z.object({ type: z.literal('one_time') }),
    collection_method: z.string(), due_at: timestamp.nullish(), review_deadline: timestamp.nullish(), sent_at: timestamp.nullish(),
    hosted_url: z.string().nullish(),
    currency: z.string(), total_amount: minor, tax: minor, credits: z.number().int(), discount_ids: z.array(id),
    amount_due: minor, amount_paid: minor, amount_refunded: minor, refund_ids: z.array(id), tags: z.array(z.string()),
    subscription_ids: z.array(id), allowed_actions: z.array(z.string()), editable_fields: z.array(z.string()),
    reminder_settings: z.object({ reminders_enabled: z.boolean() }).nullish(),
    lines: z.array(z.object({
        kind: z.string(), quantity: minor, unit_amount: minor, tax: minor, tax_inclusive: z.boolean(), description: z.string().nullish(),
        product_id: id.nullish(), subscription_id: id.nullish(), addon_id: id.nullish(), period_start: timestamp.nullish(), period_end: timestamp.nullish(),
    })).optional(),
    payments: z.array(z.object({ payment_id: id, amount: minor, status: z.string().nullish() })).nullish(),
});
const paidCard = z.object({
    payment_id: id, business_id: id, brand_id: id, customer: z.object({ customer_id: id }), invoice_id: id,
    currency: z.literal('USD'), total_amount: minor, tax: minor, status: z.literal('succeeded'), card_last_four: z.string().regex(/^\d{4}$/),
    refunds: z.array(z.unknown()).length(0), disputes: z.array(z.unknown()).length(0), refund_status: z.null().optional(),
    subscription_id: z.null().optional(), subscription_ids: z.array(id).length(0), service_periods: z.array(z.unknown()).length(0),
    is_multi_subscription: z.literal(false), includes_usage: z.literal(false), is_update_payment_method: z.literal(false),
    charge_type: z.null().optional(), checkout_session_id: z.null().optional(),
    product_cart: z.array(z.unknown()).length(0).nullish(), discounts: z.array(z.unknown()).length(0).nullish(), discount_id: z.null().optional(),
});
const noCharge = z.object({
    payment_id: z.null().optional(), payment_link: z.null().optional(), client_secret: z.null().optional(),
    refund_id: z.null().optional(), invoice_id: z.null().optional(), expires_on: z.null().optional(),
});
const DESCRIPTION = 'Callery upgrade for the rest of the paid period';
const INVOICES = '/billing/invoices';
const lockableFields = new Set(['customer', 'items', 'discounts', 'currency', 'billing_address', 'tax_id']);

interface DodoUpgradeDependencies {
    scope: ProviderScope;
    brandId: string;
    now: () => number;
    request<T>(schema: z.ZodType<T>, path: string, method?: 'GET' | 'POST' | 'DELETE', body?: object,
        headers?: { 'If-Match': string } | { 'Idempotency-Key': string }, allowDeletedDraft?: boolean): Promise<T>;
    referenceId<K extends ExternalReference['kind']>(kind: K, ref: ExternalReference<K>): string;
    verifyHostedUrl(url: string): string;
    assertNewCollection(): void;
    verifyTarget(terms: ImmediateUpgradeInvoiceTerms): Promise<void>;
    readSubscription(terms: ImmediateUpgradeInvoiceTerms): Promise<{ contract: SubscriptionSnapshot; renewalPriceMinor: number }>;
}

type Invoice = z.infer<typeof invoiceRow>;
type InvoiceRef = ExternalReference<'invoice'>;

/** Raised only by an authoritative GET 404 during recovery of the same draft deletion. */
export class DodoUpgradeDraftMissing extends PaymentProviderError {
    constructor() { super('unavailable', 'Dodo could not find the draft invoice.'); }
}

/** Invoked only for an explicitly accepted Dodo test merchant and hosted invoice origin. */
export function createDodoUpgradeInvoiceCapability(deps: DodoUpgradeDependencies): UpgradeInvoiceCapability {
    const { scope, now, request, referenceId } = deps;

    function expectedTerms(terms: ImmediateUpgradeInvoiceTerms, requireOpen = false) {
        const customer = referenceId('customer', terms.customer), subscription = referenceId('subscription', terms.subscription);
        const source = referenceId('offer', terms.sourceOffer), target = referenceId('offer', terms.targetOffer);
        const paidThrough = Date.parse(terms.sourcePaidThrough), expires = Date.parse(terms.expiresAt);
        if (scope.provider !== 'dodo' || scope.environment !== 'test' || !id.safeParse(terms.operationId).success
            || source === target || !['month', 'year'].includes(terms.interval)
            || !Number.isFinite(paidThrough) || !Number.isFinite(expires) || expires >= paidThrough || requireOpen && expires <= now()
            || [terms.principal, terms.gross, terms.targetPrice].some(money => money.currency !== 'USD'
                || !minor.safeParse(money.amountMinor).success || money.amountMinor <= 0)
            || terms.gross.amountMinor < terms.principal.amountMinor || terms.principal.amountMinor > terms.targetPrice.amountMinor) {
            throw new PaymentProviderError('invalid_request', 'Dodo requires valid exact upgrade terms for the saved paid interval.');
        }
        const hash = createHash('sha256').update(JSON.stringify([customer, subscription, source, target, terms.interval,
            paidThrough, expires, terms.targetPrice.amountMinor, terms.principal.amountMinor, terms.gross.amountMinor])).digest('hex');
        const metadata = { callery_immediate_upgrade_id: terms.operationId, callery_upgrade_terms: hash };
        return { customer, subscription, source, target, paidThrough, expires, metadata };
    }

    function simpleOwnedContract(contract: SubscriptionSnapshot, terms: ImmediateUpgradeInvoiceTerms, expected: ReturnType<typeof expectedTerms>) {
        return contract.subscription.id === expected.subscription && contract.customer.id === expected.customer && contract.status === 'active'
            && contract.interval === terms.interval && !contract.scheduledChange && !contract.cancelAtPeriodEnd;
    }

    async function verifiedSubscription(terms: ImmediateUpgradeInvoiceTerms, expected: ReturnType<typeof expectedTerms>) {
        const { contract, renewalPriceMinor } = await deps.readSubscription(terms);
        if (!simpleOwnedContract(contract, terms, expected)
            || Date.parse(contract.nextBillingAt) !== expected.paidThrough
            || contract.offer.id !== expected.source && contract.offer.id !== expected.target
            || contract.offer.id === expected.target && renewalPriceMinor !== terms.targetPrice.amountMinor) {
            throw new PaymentProviderError('preflight_failed', 'Dodo has a different subscription plan or paid boundary.');
        }
        return contract;
    }

    async function verifyBeforePayment(terms: ImmediateUpgradeInvoiceTerms, expected: ReturnType<typeof expectedTerms>) {
        const current = await verifiedSubscription(terms, expected);
        if (current.offer.id !== expected.source || expected.expires <= now()) {
            throw new PaymentProviderError('preflight_failed', 'The original Dodo period or quote has changed.');
        }
        await deps.verifyTarget(terms);
    }

    function assertOwned(row: Invoice, ref: InvoiceRef, expected: ReturnType<typeof expectedTerms>) {
        if (row.invoice_id !== ref.id || row.business_id !== scope.merchantAccount || row.customer.customer_id !== expected.customer
            || row.subscription_ids.length || row.collection_method !== 'manual'
            || row.metadata.callery_immediate_upgrade_id !== expected.metadata.callery_immediate_upgrade_id
            || row.metadata.callery_upgrade_terms !== expected.metadata.callery_upgrade_terms) {
            throw new PaymentProviderError('invalid_response', 'Dodo returned a different upgrade invoice or account.', ref);
        }
    }

    function assertPrice(row: Invoice, ref: InvoiceRef, terms: ImmediateUpgradeInvoiceTerms, expected: ReturnType<typeof expectedTerms>) {
        const line = row.lines?.length === 1 ? row.lines[0] : undefined;
        if (row.currency !== 'USD' || row.total_amount !== terms.gross.amountMinor || row.tax !== terms.gross.amountMinor - terms.principal.amountMinor
            || row.credits !== 0 || row.discount_ids.length || row.amount_refunded !== 0 || row.refund_ids.length || row.tags.length
            || !row.due_at || Date.parse(row.due_at) !== expected.expires || row.review_deadline
            || row.reminder_settings?.reminders_enabled !== false
            || !line || line.kind !== 'custom' || line.quantity !== 1 || line.unit_amount !== terms.principal.amountMinor
            || line.tax !== row.tax || line.tax_inclusive || line.description !== DESCRIPTION
            || line.product_id || line.subscription_id || line.addon_id || line.period_start || line.period_end
            || row.status !== 'draft' && row.editable_fields.some(field => lockableFields.has(field))) {
            throw new PaymentProviderError('invalid_response', 'Dodo has not proved the approved fixed USD upgrade total.', ref);
        }
    }

    function readInvoice(ref: InvoiceRef, expected: ReturnType<typeof expectedTerms>): Promise<Invoice>;
    function readInvoice(ref: InvoiceRef, expected: ReturnType<typeof expectedTerms>, allowDeletedDraft: boolean | undefined): Promise<Invoice | undefined>;
    async function readInvoice(ref: InvoiceRef, expected: ReturnType<typeof expectedTerms>, allowDeletedDraft = false) {
        const invoice = referenceId('invoice', ref);
        const row = await request(invoiceRow, `${INVOICES}/${invoice}`, 'GET', undefined, undefined, allowDeletedDraft).catch((error: unknown) => {
            if (allowDeletedDraft && error instanceof DodoUpgradeDraftMissing) return;
            if (error instanceof PaymentProviderError) throw new PaymentProviderError(error.code, error.message, ref);
            throw error;
        });
        if (row) assertOwned(row, ref, expected);
        return row;
    }

    async function observe(row: Invoice, ref: InvoiceRef, terms: ImmediateUpgradeInvoiceTerms, expected: ReturnType<typeof expectedTerms>): Promise<UpgradeInvoiceObservation> {
        const payments = row.payments ?? [];
        if (row.status === 'void' || row.status === 'uncollectable') {
            if (row.amount_due !== 0 || row.amount_paid !== 0 || payments.some(item => !['failed', 'cancelled'].includes(item.status ?? ''))) {
                return { state: 'pending' };
            }
            return { state: 'void' };
        }
        if (row.status === 'paid') {
            assertPrice(row, ref, terms, expected);
            const succeeded = payments.filter(item => item.status === 'succeeded');
            if (row.amount_due !== 0 || row.amount_paid !== terms.gross.amountMinor || succeeded.length !== 1
                || succeeded[0].amount !== terms.gross.amountMinor
                || payments.some(item => !['failed', 'cancelled', 'succeeded'].includes(item.status ?? ''))) {
                throw new PaymentProviderError('invalid_response', 'The upgrade invoice has no single exact settled payment.', ref);
            }
            const payment = await request(paidCard, `/payments/${succeeded[0].payment_id}`);
            if (payment.payment_id !== succeeded[0].payment_id || payment.invoice_id !== ref.id
                || payment.brand_id !== deps.brandId || payment.business_id !== scope.merchantAccount || payment.customer.customer_id !== expected.customer
                || payment.total_amount !== row.total_amount || payment.tax !== row.tax) {
                throw new PaymentProviderError('invalid_response', 'The settled upgrade payment does not match this invoice and account.', ref);
            }
            return { state: 'paid', payment: externalReference(scope, 'payment', payment.payment_id) };
        }
        if (row.amount_paid !== 0 || payments.some(item => !['failed', 'cancelled'].includes(item.status ?? ''))) return { state: 'pending' };
        return { state: row.status === 'draft' ? 'draft' : 'unpaid' };
    }

    return {
        async createDraft(terms) {
            deps.assertNewCollection();
            const expected = expectedTerms(terms, true);
            await verifyBeforePayment(terms, expected);
            // Dodo returns the same draft after a timeout with this key. GET the
            // singular resource for the authoritative current version and lines.
            const key = createHash('sha256').update(JSON.stringify([scope.merchantAccount, deps.brandId, terms.operationId])).digest('hex');
            const created = await request(z.object({ invoice_id: id }), INVOICES, 'POST', {
                collection_method: 'manual', currency: 'USD', customer_id: expected.customer, due_at: terms.expiresAt,
                items: [{ kind: 'custom', description: DESCRIPTION, tax_category: 'digital_products', unit_amount: terms.principal.amountMinor, quantity: 1 }],
                dunning: { reminders_enabled: false, offsets_days: [] }, metadata: expected.metadata,
            }, { 'Idempotency-Key': `callery-upgrade-${key}` });
            const ref = externalReference(scope, 'invoice', created.invoice_id);
            const row = await readInvoice(ref, expected);
            // Record ownership first so an off-price draft can still be deleted.
            // The payable path independently verifies the exact terms before any charge.
            return { invoice: ref, revision: String(row.row_version) };
        },
        async makePayable(terms, draft) {
            deps.assertNewCollection();
            const expected = expectedTerms(terms, true);
            await verifyBeforePayment(terms, expected);
            const ref = draft.invoice;
            const row = await readInvoice(ref, expected);
            assertPrice(row, ref, terms, expected);
            if (row.status === 'draft') {
                if (!row.allowed_actions.includes('finalize') || draft.revision !== String(row.row_version)) {
                    throw new PaymentProviderError('preflight_failed', 'The approved upgrade draft changed before finalization.', ref);
                }
                const issued = await request(invoiceRow, `${INVOICES}/${ref.id}/finalize`, 'POST', { send: false }, { 'If-Match': draft.revision });
                assertOwned(issued, ref, expected);
                assertPrice(issued, ref, terms, expected);
            }
            const open = await readInvoice(ref, expected);
            assertPrice(open, ref, terms, expected);
            if (open.status !== 'open' || open.amount_due !== terms.gross.amountMinor || (await observe(open, ref, terms, expected)).state !== 'unpaid'
                || expected.expires <= now()) throw new PaymentProviderError('preflight_failed', 'The exact USD invoice is no longer available to pay.', ref);
            const link = await request(checkoutPage, `${INVOICES}/${ref.id}/hosted-link`, 'POST');
            if (Date.parse(link.expires_at) <= now() || Date.parse(link.expires_at) > expected.expires) {
                throw new PaymentProviderError('invalid_response', 'The hosted invoice can outlive the approved payment window.', ref);
            }
            const current = await readInvoice(ref, expected);
            assertPrice(current, ref, terms, expected);
            if (current.status !== 'open' || current.amount_due !== terms.gross.amountMinor
                || (await observe(current, ref, terms, expected)).state !== 'unpaid' || expected.expires <= now()
                || !current.sent_at || current.hosted_url !== link.hosted_url) {
                throw new PaymentProviderError('preflight_failed', 'The upgrade invoice changed before its hosted link was issued.', ref);
            }
            return { invoice: ref, redirectUrl: deps.verifyHostedUrl(link.hosted_url), expiresAt: link.expires_at };
        },
        async inspect(terms, invoice, options) {
            const expected = expectedTerms(terms);
            const row = await readInvoice(invoice, expected, options?.allowDeletedDraft);
            if (!row) return { state: 'void' };
            return observe(row, invoice, terms, expected);
        },
        async voidUnpaid(terms, invoice) {
            const expected = expectedTerms(terms);
            const current = await readInvoice(invoice, expected);
            const state = await observe(current, invoice, terms, expected);
            const headers = { 'If-Match': String(current.row_version) };
            if (state.state === 'draft' && current.allowed_actions.includes('delete')) {
                await request(z.undefined(), `${INVOICES}/${invoice.id}`, 'DELETE', undefined, headers);
                return { state: 'void' };
            }
            if (state.state !== 'unpaid') return state;
            if (!current.allowed_actions.includes('void')) {
                throw new PaymentProviderError('preflight_failed', 'The unpaid invoice cannot yet be voided.', invoice);
            }
            const ended = await request(invoiceRow, `${INVOICES}/${invoice.id}/void`, 'POST', undefined, headers);
            assertOwned(ended, invoice, expected);
            return observe(ended, invoice, terms, expected);
        },
        async switchPaid(terms, invoice, payment) {
            const expected = expectedTerms(terms);
            const paymentId = referenceId('payment', payment);
            const state = await observe(await readInvoice(invoice, expected), invoice, terms, expected);
            if (state.state !== 'paid' || state.payment.id !== paymentId) {
                throw new PaymentProviderError('preflight_failed', 'Dodo has not confirmed the original upgrade invoice payment.', invoice);
            }
            const prior = await verifiedSubscription(terms, expected);
            if (prior.offer.id === expected.target) return prior;
            await deps.verifyTarget(terms);
            if (expected.paidThrough <= now()) throw new PaymentProviderError('preflight_failed', 'The original Dodo paid period has ended.', invoice);
            await request(noCharge, `/subscriptions/${expected.subscription}/change-plan`, 'POST', {
                product_id: expected.target, quantity: 1, effective_at: 'immediately', proration_billing_mode: 'do_not_bill',
                on_payment_failure: 'prevent_change', metadata: { callery_immediate_upgrade_id: terms.operationId },
            });
            const updated = await verifiedSubscription(terms, expected).catch(() => null);
            if (updated?.offer.id !== expected.target) throw new PaymentProviderError('uncertain', 'Dodo has not confirmed the paid no-charge switch.', invoice);
            return updated;
        },
        async verifyAppliedSwitch(terms) {
            const expected = expectedTerms(terms);
            const { contract, renewalPriceMinor } = await deps.readSubscription(terms);
            if (simpleOwnedContract(contract, terms, expected) && contract.offer.id === expected.target
                && renewalPriceMinor === terms.targetPrice.amountMinor && Date.parse(contract.nextBillingAt) >= expected.paidThrough) return contract;
        },
    };
}
