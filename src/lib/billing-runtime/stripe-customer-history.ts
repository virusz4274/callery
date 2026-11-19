import 'server-only';
import { createHash, createHmac } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import type Stripe from 'stripe';
import type { Db, Filter } from 'mongodb';
import { featureSigningKey } from '@/lib/signing-key';
import { createStripeClient, getStripe } from '@/lib/stripe';
import { stripeObjectId } from '@/lib/stripe/objects';
import { findRetiredStripeAccount } from '@/lib/stripe/retired-source-events';
import { PREPAID_TOPUPS, type PrepaidTopup } from '@/lib/stripe/prepaid-topup';
import type { BillingHistoryInvoice } from '@/lib/billing/public-types';
import { PaymentProviderError } from '@/lib/billing/providers/contract';
import type { User } from '@/lib/db/types';

type StripeHistoryClient = Pick<Stripe, 'accounts' | 'customers' | 'invoices' | 'paymentIntents'>;
type ArchiveFeed = 'invoices' | 'topups';
type Archive = {
    subject: string;
    authorizationId: string;
    merchant: string;
    customer: string;
    environment: 'test' | 'live';
    appliedAt: Date;
};

const cursorAudience = 'callery:billing-history:stripe';
const invoiceId = /^in_[A-Za-z0-9]+$/;
const attemptId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const readOptions = { timeout: 5_000, maxNetworkRetries: 0 };
const invalidArchive = () => new PaymentProviderError('invalid_response', 'Historical invoices could not be verified.');

function historyCursorKey() {
    const material = featureSigningKey('APP_SIGNING_SECRET', 'billing-history-cursor');
    return createHmac('sha256', material).update(cursorAudience).digest();
}

function cursorSubject(archive: Archive) {
    return createHash('sha256').update(JSON.stringify([
        archive.subject, archive.authorizationId, archive.merchant, archive.environment, archive.customer,
    ])).digest('hex');
}

async function readCursor(cursor: string, archive: Archive, feed: ArchiveFeed) {
    try {
        if (cursor.length > 1_024) throw invalidArchive();
        const { payload } = await jwtDecrypt(cursor, historyCursorKey(), {
            audience: `${cursorAudience}:${feed}`, subject: cursorSubject(archive),
            keyManagementAlgorithms: ['dir'], contentEncryptionAlgorithms: ['A256GCM'], requiredClaims: ['exp'],
        });
        return payload;
    } catch {
        throw new PaymentProviderError('invalid_request', 'Reopen billing history from the most recent page.');
    }
}

function writeCursor(values: Record<string, string | number>, archive: Archive, feed: ArchiveFeed) {
    return new EncryptJWT(values).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setSubject(cursorSubject(archive)).setAudience(`${cursorAudience}:${feed}`).setExpirationTime('2h').encrypt(historyCursorKey());
}

function invoiceStatus(status: Stripe.Invoice['status']): BillingHistoryInvoice['status'] {
    if (status === 'paid') return 'Paid';
    if (status === 'void' || status === 'uncollectible') return 'Failed';
    return 'Pending';
}

function stripeReceipt(value: string | null | undefined, kind: 'invoice' | 'charge') {
    if (!value) return;
    try {
        const url = new URL(value);
        const allowed = kind === 'invoice'
            ? url.origin === 'https://invoice.stripe.com' && url.pathname.startsWith('/i/')
            : url.origin === 'https://pay.stripe.com' && url.pathname.startsWith('/receipts/payment/');
        if (allowed && !url.username && !url.password) return url.href;
    } catch { /* The verified row remains available if its receipt link is invalid. */ }
}

function openArchive(user: User): Archive {
    const migration = user.billingMigration;
    if (!user.localBilling || migration?.state !== 'applied') throw invalidArchive();
    const { sourceScope, retiredStripe } = migration;
    const customer = retiredStripe.stripeCustomerId;
    if (sourceScope.provider !== 'stripe' || !/^acct_[A-Za-z0-9]+$/.test(sourceScope.merchantAccount)
        || !['test', 'live'].includes(sourceScope.environment) || !customer || !/^cus_[A-Za-z0-9]+$/.test(customer)
        || !Number.isFinite(migration.appliedAt.valueOf())) throw invalidArchive();
    return { subject: user.authSubject, authorizationId: migration.authorizationId, merchant: sourceScope.merchantAccount,
        customer, environment: sourceScope.environment, appliedAt: migration.appliedAt };
}

function createArchiveClient(archive: Archive, settings: Readonly<Record<string, string | undefined>> = process.env) {
    const keys = [settings.STRIPE_MIGRATION_READ_KEY?.trim(), settings.STRIPE_SECRET_KEY?.trim()];
    const key = keys.find(candidate => candidate && new RegExp(`^(sk|rk)_${archive.environment}_`).test(candidate));
    if (!key) throw new PaymentProviderError('unsupported', 'The historical Stripe connection is unavailable.');
    return createStripeClient(key);
}

function projectLegacyStripeInvoice(invoice: Stripe.Invoice, customer: string, legacy: boolean): BillingHistoryInvoice {
    return {
        id: legacy ? invoice.id : createHash('sha256').update(JSON.stringify(['stripe', customer, invoice.id])).digest('hex'),
        ...(!legacy ? { reference: invoice.number ?? undefined, currency: invoice.currency.toUpperCase() } : {}),
        date: new Date(invoice.created * 1_000).toISOString(),
        amount: (invoice.amount_paid || invoice.amount_due || 0) / 100,
        status: invoiceStatus(invoice.status),
        url: invoice.hosted_invoice_url,
    };
}

export async function listLegacyStripeInvoices(customer: string, limit: number, legacy: boolean) {
    const invoices = await getStripe().invoices.list({ customer, limit });
    return invoices.data.map(invoice => projectLegacyStripeInvoice(invoice, customer, legacy));
}

async function verifyArchive(db: Db, archive: Archive, resolveClient: (archive: Archive) => StripeHistoryClient) {
    const owner = await findRetiredStripeAccount(db, archive.customer, archive.environment, archive.merchant);
    if (owner?.subject !== archive.subject || owner.migration.authorizationId !== archive.authorizationId) throw invalidArchive();

    const stripe = resolveClient(archive);
    const account = await stripe.accounts.retrieve(null, undefined, readOptions);
    if (account.id !== archive.merchant) throw invalidArchive();

    const ownership = await stripe.customers.retrieve(archive.customer, undefined, readOptions);
    const live = archive.environment === 'live';
    if (ownership.deleted || ownership.id !== archive.customer || ownership.livemode !== live) throw invalidArchive();
    return stripe;
}

/** The applied migration identifies the historical owner. Each feed has its own cursor. */
export function createArchivedStripeHistory(user: User, getDb: () => Promise<Db>,
    resolveClient: (archive: Archive) => StripeHistoryClient = createArchiveClient,
) {
    let verified: Promise<{ stripe: StripeHistoryClient; db: Db }> | undefined;
    const connection = (archive: Archive) => verified ??= getDb().then(async db => ({ stripe: await verifyArchive(db, archive, resolveClient), db }));
    return {
        async invoices(limit: number, cursor?: string) {
            const archive = openArchive(user);
            const after = cursor ? (await readCursor(cursor, archive, 'invoices')).invoice : undefined;
            if (cursor && (typeof after !== 'string' || !invoiceId.test(after))) throw invalidArchive();
            const { stripe } = await connection(archive);
            return listArchivedInvoices(stripe, archive, limit, typeof after === 'string' ? after : undefined);
        },
        async topups(limit: number, cursor?: string) {
            const archive = openArchive(user);
            const claims = cursor ? await readCursor(cursor, archive, 'topups') : undefined;
            const { stripe, db } = await connection(archive);
            return listArchivedTopups(stripe, db, archive, limit, claims ? { attempt: claims.attempt, created: claims.created } : undefined);
        },
    };
}

async function listArchivedInvoices(stripe: StripeHistoryClient, archive: Archive, limit: number, after?: string) {
    const live = archive.environment === 'live';

    const through = Math.floor(archive.appliedAt.valueOf() / 1_000);
    const page = await stripe.invoices.list({
        customer: archive.customer, limit, created: { lte: through }, ...(after ? { starting_after: after } : {}),
    }, readOptions);
    const ids = page.data.map(row => row.id);
    if (page.data.length > limit || new Set(ids).size !== ids.length || (after && ids.includes(after))) throw invalidArchive();
    const invoices = page.data.map((row): BillingHistoryInvoice => {
        if (stripeObjectId(row.customer) !== archive.customer || row.livemode !== live || !invoiceId.test(row.id)
            || row.currency !== 'usd' || !Number.isSafeInteger(row.created) || row.created <= 0 || row.created > through
            || !Number.isSafeInteger(row.amount_paid) || !Number.isSafeInteger(row.amount_due)) throw invalidArchive();
        const reference = row.number && /^[A-Z0-9-]{1,40}$/i.test(row.number) ? row.number : undefined;
        return {
            id: createHash('sha256').update(JSON.stringify(['stripe', archive.merchant, archive.environment, row.id])).digest('hex'),
            reference, date: new Date(row.created * 1_000).toISOString(), currency: 'USD',
            amount: (row.status === 'paid' ? row.amount_paid : row.amount_due) / 100,
            status: invoiceStatus(row.status), url: row.status === 'paid' ? stripeReceipt(row.hosted_invoice_url, 'invoice') : undefined,
        };
    });
    if (!page.has_more) return { invoices };
    const last = ids.at(-1);
    if (!last) throw invalidArchive();
    return { invoices, nextCursor: await writeCursor({ invoice: last }, archive, 'invoices') };
}

function topupStatus(charge: Stripe.Charge): BillingHistoryInvoice['status'] {
    if (charge.disputed) return 'Disputed';
    if (charge.refunded) return 'Refunded';
    if (charge.amount_refunded > 0) return 'Partially refunded';
    return 'Paid';
}

async function listArchivedTopups(stripe: StripeHistoryClient, db: Db, archive: Archive, limit: number,
    after?: { attempt?: unknown; created?: unknown },
) {
    const filter: Filter<PrepaidTopup> = { authSubject: archive.subject, customerId: archive.customer, currency: 'usd',
        state: { $in: ['complete', 'needs_review'] }, creditGrantId: { $type: 'string' }, paymentIntentId: { $type: 'string' },
        createdAt: { $lte: archive.appliedAt } };
    if (after) {
        if (typeof after.attempt !== 'string' || !attemptId.test(after.attempt) || typeof after.created !== 'number'
            || !Number.isSafeInteger(after.created) || after.created <= 0 || after.created > archive.appliedAt.valueOf()) throw invalidArchive();
        const boundary = new Date(after.created);
        filter.$or = [{ createdAt: { $lt: boundary } }, { createdAt: boundary, _id: { $lt: after.attempt } }];
    }
    const rows = await db.collection<PrepaidTopup>(PREPAID_TOPUPS).find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit + 1).toArray();
    const page = rows.slice(0, limit);
    const through = Math.floor(archive.appliedAt.valueOf() / 1_000);
    const live = archive.environment === 'live';
    const invoices = await Promise.all(page.map(async (row): Promise<BillingHistoryInvoice> => {
        const intentId = row.paymentIntentId;
        if (!intentId || !/^pi_[A-Za-z0-9]+$/.test(intentId) || !attemptId.test(row._id)
            || row.authSubject !== archive.subject || row.customerId !== archive.customer || row.currency !== 'usd'
            || !Number.isSafeInteger(row.amountMinor) || row.amountMinor <= 0) throw invalidArchive();
        const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ['latest_charge'] }, readOptions);
        const charge = intent.latest_charge;
        if (intent.id !== intentId || stripeObjectId(intent.customer) !== archive.customer || intent.livemode !== live
            || intent.currency !== 'usd' || intent.status !== 'succeeded' || intent.amount_received !== row.amountMinor
            || intent.metadata?.purpose !== 'usage_topup' || intent.metadata?.authSubject !== archive.subject
            || intent.metadata?.topupAttemptId !== row._id || !charge || typeof charge === 'string'
            || !/^ch_[A-Za-z0-9]+$/.test(charge.id) || stripeObjectId(charge.payment_intent) !== intentId
            || stripeObjectId(charge.customer) !== archive.customer
            || charge.livemode !== live || charge.currency !== 'usd' || !charge.paid || !charge.captured || charge.amount_captured !== row.amountMinor
            || !Number.isSafeInteger(charge.created) || charge.created <= 0 || charge.created > through
            || !Number.isSafeInteger(charge.amount_refunded) || charge.amount_refunded < 0 || charge.amount_refunded > row.amountMinor
            || charge.refunded !== (charge.amount_refunded === row.amountMinor)) throw invalidArchive();
        return {
            id: createHash('sha256').update(JSON.stringify(['stripe', archive.merchant, archive.environment, intentId])).digest('hex'),
            reference: row.kind === 'automatic' ? 'Automatic usage credit purchase' : 'Usage credit purchase',
            date: new Date(charge.created * 1_000).toISOString(), currency: 'USD', amount: row.amountMinor / 100,
            status: topupStatus(charge), url: stripeReceipt(charge.receipt_url, 'charge'),
        };
    }));
    if (rows.length <= limit) return { invoices };
    const last = page.at(-1)!;
    return { invoices, nextCursor: await writeCursor({ attempt: last._id, created: last.createdAt.valueOf() }, archive, 'topups') };
}
