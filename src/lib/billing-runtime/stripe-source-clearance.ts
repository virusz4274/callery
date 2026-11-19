import type Stripe from 'stripe';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import { invoiceLinePriceId } from '@/lib/stripe/objects';
import { migrationEvidenceKey, type MigrationWalletEvidence } from './migration-baseline';
import { proveRetiredStripeWallet } from './stripe-migration-wallet-proof';
import { readReviewedStripeMigration } from './migration-staging';
import { readStripeMigrationBaseline, type MigrationSnapshotAuthority } from './stripe-migration-reader';
import type { BillingMigrationActiveCutover, BillingMigrationWalletRetirement } from './migration-types';
import { proveStripeLifetimeOwnership, readReviewedLifetimeOwnership, type StripeLifetimeSource } from './stripe-lifetime-ownership';
import { verifyActiveStripeCutover, type StripeCutoverCancellation, type StripePaidCoverage } from './stripe-active-cutover';

interface StripeSourceScope { merchantAccount: string; environment: 'test' | 'live' }
export interface StripeSourceClearanceInput extends StripeSourceScope { subject: string; reviewId: string }
const LIST_BOUND = 500;
const CHARGE_BOUND = 100;
const endedSchedules = new Set(['completed', 'released', 'canceled']);
const endedSubscriptions = new Set(['canceled', 'incomplete_expired']);
const separatelyProved = new Set(['provider_settlement_verification_required', 'source_renewal_and_discounts_unverified', 'source_credit_eligibility_and_retirement_unverified']);
const sourceMaySettleAfterStaging = new Set([
    'acceptedWork', 'unsettledLedgerOutbox', 'pendingMeters', 'uninvoicedUsagePeriods', 'held_wallet_credit',
    'source_remote_grants_still_eligible', 'source_grant_retirement_and_credit_allocation_need_settlement_proof',
    'source_wallet_retirement_requires_migration_fence',
]);
const objectId = (value: string | { id: string } | null | undefined) => typeof value === 'string' ? value : value?.id;

class IncompleteProviderRead extends Error {}
async function complete<T>(stream: AsyncIterable<T>, limit = LIST_BOUND): Promise<T[]> {
    const rows: T[] = [];
    for await (const row of stream) {
        if (rows.length >= limit) throw new IncompleteProviderRead();
        rows.push(row);
    }
    return rows;
}

interface RemoteReadInput extends StripeSourceScope {
    customer: string;
    contract: string;
    boundary: Date;
    coverage?: StripePaidCoverage;
    lifetime?: StripeLifetimeSource;
    accountKey: string;
    knownGrants: Set<string>;
    walletEvidence?: MigrationWalletEvidence;
    walletTotals: Parameters<typeof proveRetiredStripeWallet>[1]['totals'];
    stageRetirement: boolean;
    verifyActiveAt?: Date;
    activeMeterPrices?: [string, string];
    stagedCutover?: BillingMigrationActiveCutover;
    knownActiveDeposits?: Set<string>;
}

async function confirmsPaidCoverage(stripe: Stripe, input: RemoteReadInput, invoice: Stripe.Invoice, intents: Stripe.PaymentIntent[], charges: Stripe.Charge[]) {
    const { contract, coverage } = input;
    if (!coverage || invoice.status !== 'paid' || invoice.currency !== 'usd' || objectId(invoice.parent?.subscription_details?.subscription) !== contract
        || invoice.amount_remaining !== 0 || invoice.pre_payment_credit_notes_amount || invoice.post_payment_credit_notes_amount
        || !Number.isSafeInteger(invoice.amount_due) || !Number.isSafeInteger(invoice.amount_paid)
        || invoice.amount_due < 0 || invoice.amount_paid < 0 || invoice.amount_due > 0 && invoice.amount_paid === 0) return false;
    const lines = await complete(stripe.invoices.listLineItems(invoice.id, { limit: 100 }));
    if (!lines.some(line => {
        const item = line.parent?.subscription_item_details;
        return invoiceLinePriceId(line) === coverage.price && line.currency === 'usd' && line.quantity === 1
            && item?.subscription === contract && item.proration === false && line.period.start === coverage.startsAt && line.period.end === coverage.endsAt;
    })) return false;
    if (invoice.amount_paid === 0) return !input.verifyActiveAt;
    const payments = await complete(stripe.invoicePayments.list({ invoice: invoice.id, limit: 100 }));
    let collectedMinor = 0;
    const appliedIntents = new Set<string>();
    for (const payment of payments) {
        if (payment.status !== 'paid') continue;
        const intentId = objectId(payment.payment.payment_intent);
        const intent = intents.find(row => row.id === intentId);
        const charge = charges.find(row => row.id === objectId(intent?.latest_charge));
        if (payment.payment.type !== 'payment_intent' || !intentId || appliedIntents.has(intentId) || objectId(payment.invoice) !== invoice.id || payment.currency !== 'usd'
            || !payment.amount_paid || !Number.isSafeInteger(payment.amount_paid) || payment.amount_paid < 0
            || intent?.status !== 'succeeded' || intent.currency !== 'usd' || intent.amount_received < payment.amount_paid
            || !charge?.paid || !charge.captured || charge.currency !== 'usd' || charge.amount_captured < payment.amount_paid
            || objectId(charge.payment_intent) !== intent.id || charge.disputed || charge.amount_refunded || charge.refunded) return false;
        appliedIntents.add(intentId);
        collectedMinor += payment.amount_paid;
    }
    return Number.isSafeInteger(collectedMinor) && collectedMinor === invoice.amount_paid;
}

async function observeGrantBalances(stripe: Stripe, customer: string, live: boolean, grants: Stripe.Billing.CreditGrant[]) {
    if (grants.length > 50) throw new IncompleteProviderRead();
    const byGrant = new Map<string, { availableMinor: number; ledgerMinor: number }>();
    let availableMinor = 0, ledgerMinor = 0;
    for (let offset = 0; offset < grants.length; offset += 5) {
        const group = grants.slice(offset, offset + 5);
        const balances = await Promise.all(group.map(grant => stripe.billing.creditBalanceSummaries.retrieve({
            customer, filter: { type: 'credit_grant', credit_grant: grant.id },
        })));
        for (const [index, summary] of balances.entries()) {
            if (objectId(summary.customer) !== customer || summary.livemode !== live || summary.balances.length > 1) return;
            let currentAvailable = 0, currentLedger = 0;
            for (const balance of summary.balances) {
                const available = balance.available_balance.monetary, ledger = balance.ledger_balance.monetary;
                if (available?.currency !== 'usd' || ledger?.currency !== 'usd' || !Number.isSafeInteger(available.value) || available.value < 0
                    || !Number.isSafeInteger(ledger.value) || available.value > ledger.value) return;
                currentAvailable = available.value;
                currentLedger = ledger.value;
            }
            byGrant.set(group[index].id, { availableMinor: currentAvailable, ledgerMinor: currentLedger });
            availableMinor += currentAvailable;
            ledgerMinor += currentLedger;
            if (!Number.isSafeInteger(availableMinor) || !Number.isSafeInteger(ledgerMinor)) return;
        }
    }
    return { totals: { availableMinor, ledgerMinor }, byGrant };
}

/** Stripe-only boundary. Every SDK operation here is a read. */
async function readSourceCollectionEvidence(stripe: Stripe, input: RemoteReadInput) {
    const { customer, contract, coverage, boundary, knownGrants } = input;
    const live = input.environment === 'live';
    const blockers = new Set<string>();
    const merchant = await stripe.accounts.retrieve(null);
    if (merchant.id !== input.merchantAccount) return { blockers: ['source_merchant_mismatch'], counts: {} };
    const owned = await stripe.customers.retrieve(customer, { expand: ['cash_balance'] });
    if (owned.deleted || owned.id !== customer || owned.livemode !== live) return { blockers: ['source_customer_or_environment_mismatch'], counts: {} };
    const belongs = (row: { customer: string | { id: string } | null; livemode: boolean }) => objectId(row.customer) === customer && row.livemode === live;
    const [subscriptions, schedules, invoices, pendingInvoiceItems, checkouts, intents, charges, grants, notes] = await Promise.all([
        complete(stripe.subscriptions.list({ customer, status: 'all', limit: 100 })),
        complete(stripe.subscriptionSchedules.list({ customer, limit: 100 })),
        complete(stripe.invoices.list({ customer, limit: 100 })),
        complete(stripe.invoiceItems.list({ customer, pending: true, limit: 100 })),
        complete(stripe.checkout.sessions.list({ customer, status: 'open', limit: 100 })),
        complete(stripe.paymentIntents.list({ customer, limit: 100 })),
        complete(stripe.charges.list({ customer, limit: 100 }), CHARGE_BOUND),
        complete(stripe.billing.creditGrants.list({ customer, limit: 100 })),
        complete(stripe.creditNotes.list({ customer, limit: 100 })),
    ]);
    const collections = [subscriptions, schedules, invoices, pendingInvoiceItems, checkouts, intents, charges, grants, notes];
    if (collections.some(rows => rows.some(row => !belongs(row)) || new Set(rows.map(row => row.id)).size !== rows.length)) {
        return { blockers: ['source_provider_evidence_identity_mismatch'], counts: {} };
    }
    const end = Math.floor(boundary.getTime() / 1_000);
    const current = subscriptions.find(row => row.id === contract);
    const verifyActiveAt = input.verifyActiveAt;
    let cancellation: StripeCutoverCancellation | undefined;
    if (verifyActiveAt) {
        if (!current || !coverage) blockers.add('source_active_contract_identity_unverified');
        else {
            const active = verifyActiveStripeCutover(current, coverage, verifyActiveAt, input.activeMeterPrices);
            if (active.blocker) blockers.add(active.blocker);
            cancellation = active.cancellation;
        }
        if (subscriptions.some(row => row.id !== contract && !endedSubscriptions.has(row.status))) blockers.add('source_other_subscription_collection_open');
    } else if (!current || current.status !== 'canceled' || !current.ended_at || current.ended_at > end
        || subscriptions.some(row => !endedSubscriptions.has(row.status))) blockers.add('source_subscription_collection_still_open');
    if (input.stagedCutover && !verifyActiveAt && current?.ended_at
        && current.ended_at * 1_000 < input.stagedCutover.paidThrough.getTime()) {
        blockers.add('source_ended_before_staged_paid_through');
    }
    if (schedules.some(row => !endedSchedules.has(row.status))) blockers.add('source_subscription_schedule_still_open');
    if (invoices.some(row => !['paid', 'void'].includes(row.status || '') || row.amount_remaining !== 0) || pendingInvoiceItems.length) {
        blockers.add('source_invoice_obligation_open');
    }
    let lifetimeOwnership: Exclude<Awaited<ReturnType<typeof proveStripeLifetimeOwnership>>, { blocker: string }>;
    if (input.lifetime) {
        const ownership = current && await proveStripeLifetimeOwnership(stripe, input.lifetime, { subscription: current, invoices, intents, charges, live, boundarySeconds: end });
        if (!ownership) blockers.add('source_lifetime_payment_or_usage_contract_unverified');
        else if ('blocker' in ownership && ownership.blocker) blockers.add(ownership.blocker);
        else lifetimeOwnership = ownership;
    } else {
        const paid = invoices.find(row => row.id === coverage?.invoice);
        if (!paid || !await confirmsPaidCoverage(stripe, input, paid, intents, charges)) blockers.add('source_paid_invoice_missing_or_changed');
    }
    // A later paid invoice can supersede the reviewed service interval, even after cancellation.
    if (invoices.some(row => row.status === 'paid' && (row.period_end > end || row.created > end && row.amount_paid > 0))) {
        blockers.add('source_invoice_extends_past_reviewed_boundary');
    }
    if (input.stagedCutover && coverage && !verifyActiveAt) {
        const stagedEnd = input.stagedCutover.paidThrough.getTime() / 1_000;
        for (const invoice of invoices) {
            if (invoice.id === coverage.invoice || invoice.status !== 'paid' || objectId(invoice.parent?.subscription_details?.subscription) !== contract
                || (invoice.created < stagedEnd && invoice.period_end <= stagedEnd)) continue;
            const lines = await complete(stripe.invoices.listLineItems(invoice.id, { limit: 100 }));
            if (lines.some(line => line.parent?.subscription_item_details?.subscription === contract && line.period.end > stagedEnd)) {
                blockers.add('source_service_invoiced_past_staged_paid_through');
                break;
            }
        }
    }
    if (checkouts.length || intents.some(row => !['succeeded', 'canceled'].includes(row.status))) {
        blockers.add('source_payment_or_checkout_still_open');
    }
    if (charges.some(row => row.status === 'pending' || row.paid && !row.captured)) blockers.add('source_payment_or_checkout_still_open');
    if (charges.some(row => row.amount_refunded || row.refunded || row.disputed) || notes.some(row => row.status !== 'void')) {
        blockers.add('source_refund_dispute_or_credit_note_needs_reconciliation');
    }
    const paidCharges = charges.filter(row => row.paid);
    for (let offset = 0; offset < paidCharges.length; offset += 5) {
        const group = await Promise.all(paidCharges.slice(offset, offset + 5).map(async charge => ({ charge: charge.id,
            refunds: await complete(stripe.refunds.list({ charge: charge.id, limit: 20 }), 20),
        })));
        if (group.some(({ charge, refunds }) => refunds.some(row => objectId(row.charge) !== charge))) {
            blockers.add('source_provider_evidence_identity_mismatch');
        }
        if (group.some(({ refunds }) => refunds.some(row => row.status !== 'failed' && row.status !== 'canceled'))) {
            blockers.add('source_refund_dispute_or_credit_note_needs_reconciliation');
        }
    }
    if (owned.balance !== 0 || Object.values(owned.invoice_credit_balance || {}).some(amount => amount !== 0)
        || Object.values(owned.cash_balance?.available || {}).some(amount => amount !== 0)) blockers.add('source_customer_balance_needs_reconciliation');
    const grantIds = new Set(grants.map(row => migrationEvidenceKey('stripe-grant', row.id)));
    if ([...grantIds].some(id => !knownGrants.has(id)) || [...knownGrants].some(id => !grantIds.has(id))) blockers.add('source_grant_lineage_differs_from_review');
    if (!input.stageRetirement && grants.some(row => (!row.voided_at || row.voided_at > end) && (!row.expires_at || row.expires_at > end))) {
        blockers.add('source_remote_grants_still_eligible');
    }
    const remoteGrantBalances = await observeGrantBalances(stripe, customer, live, grants);
    if (!remoteGrantBalances) blockers.add('source_remote_grant_balances_unverified');
    const originalDepositIds = input.knownActiveDeposits ?? new Set(input.walletEvidence?.deposits.map(row => row.depositEvidence));
    if (intents.some(row => row.status === 'succeeded' && row.metadata?.purpose === 'usage_topup'
        && !originalDepositIds.has(migrationEvidenceKey('stripe-deposit', row.id)))) blockers.add('source_unreconciled_topup_payment');
    let walletCarryover: Awaited<ReturnType<typeof proveRetiredStripeWallet>>;
    if (grants.length || knownGrants.size || input.walletTotals.fundedMicros !== 0) {
        if (input.walletEvidence && remoteGrantBalances && !blockers.size) {
            walletCarryover = await proveRetiredStripeWallet(stripe, { accountKey: input.accountKey, evidence: input.walletEvidence, grants,
                balances: remoteGrantBalances.byGrant, stageRetirement: input.stageRetirement, customer, live, boundarySeconds: end,
                intents, charges, invoices, totals: input.walletTotals }, complete);
        }
        if (!walletCarryover) blockers.add('source_grant_retirement_and_credit_allocation_need_settlement_proof');
    }
    if (cancellation && coverage && verifyActiveAt) {
        const latest = await stripe.subscriptions.retrieve(contract);
        const active = verifyActiveStripeCutover(latest, coverage, verifyActiveAt, input.activeMeterPrices);
        if (latest.id !== contract || !belongs(latest) || active.cancellation !== cancellation) {
            blockers.add('source_cancellation_changed_during_provider_read');
            cancellation = undefined;
        }
    }
    return { blockers: [...blockers], remoteGrantBalances: remoteGrantBalances?.totals, walletCarryover, lifetimeOwnership, cancellation,
        counts: { subscriptions: subscriptions.length, schedules: schedules.length,
        invoices: invoices.length, paymentIntents: intents.length, charges: charges.length, remoteGrants: grants.length, creditNotes: notes.length } };
}

type WalletProof = NonNullable<Awaited<ReturnType<typeof proveRetiredStripeWallet>>>;
type RetirementContext = Pick<BillingMigrationWalletRetirement, 'sourceCustomerId' | 'sourceSubscriptionId' | 'sourceCustomerGeneration'
    | 'sourceCheckpointId' | 'sourceScope' | 'proposedCutoverAt' | 'reviewId'>;

function matchesRetirementApproval(approval: BillingMigrationWalletRetirement | undefined, context: RetirementContext, proof: WalletProof) {
    return approval?.version === 1 && approval.sourceCheckpointId === context.sourceCheckpointId
        && approval.sourceScope.provider === context.sourceScope.provider && approval.sourceScope.environment === context.sourceScope.environment
        && approval.sourceScope.merchantAccount === context.sourceScope.merchantAccount && approval.sourceCustomerId === context.sourceCustomerId
        && approval.sourceSubscriptionId === context.sourceSubscriptionId && approval.sourceCustomerGeneration === context.sourceCustomerGeneration
        && context.proposedCutoverAt > approval.armedAt && approval.openingMicros === proof.carryover.provenOpeningMicros
        && approval.grants.length === proof.terminalGrants.length && proof.terminalGrants.every((grant, index) =>
            grant.id === approval.grants[index].id && grant.openingMinor === approval.grants[index].openingMinor
            && grant.retiredAt !== undefined && grant.retiredAt >= Math.ceil(approval.armedAt.getTime() / 1_000));
}

type SourceVerification = 'ended' | 'retirement' | 'active_cutover';

async function readStripeSourceClearance(db: Db, stripe: Stripe, input: StripeSourceClearanceInput, now: Date,
    verification: SourceVerification, authority?: MigrationSnapshotAuthority) {
    const { subject, reviewId, merchantAccount, environment } = input;
    const stageRetirement = verification === 'retirement', activeCutover = verification === 'active_cutover';
    if (!/^[a-f0-9]{64}$/.test(reviewId) || !/^acct_[A-Za-z0-9]+$/.test(merchantAccount) || !['test', 'live'].includes(environment)) {
        throw new Error('A reviewed migration ID and explicit Stripe merchant/mode are required.');
    }
    const reviewed = await readReviewedStripeMigration(db, subject, reviewId);
    const reviewedSource = reviewed.source;
    const blockers = new Set(reviewedSource.blockers.filter(code => !separatelyProved.has(code)));
    const deferrable = (code: string) => sourceMaySettleAfterStaging.has(code)
        || code === 'source_wallet_chain_or_invoice_history_incomplete' && reviewedSource.checkpoints.uninvoicedUsagePeriods > 0;
    type CollectionEvidence = Awaited<ReturnType<typeof readSourceCollectionEvidence>>;
    const result = (counts: CollectionEvidence['counts'] = {}, remoteGrantBalances?: CollectionEvidence['remoteGrantBalances'],
        walletCarryover?: WalletProof, retirementContext?: RetirementContext, walletRetirementReviewId?: string,
        lifetimeOwnership?: CollectionEvidence['lifetimeOwnership'], cancellation?: StripeCutoverCancellation, activeCutoverId?: string) => ({
        preview: {
            version: 1 as const, accountKey: reviewedSource.accountKey, reviewId, sourceCheckpointId: reviewedSource.checkpointId,
            sourceMerchant: migrationEvidenceKey('stripe-merchant', merchantAccount), environment,
            observedAt: now.toISOString(), sourceClearanceObserved: verification === 'ended' && blockers.size === 0, blockers: [...blockers].sort(), counts, remoteGrantBalances,
            walletCarryover: walletCarryover?.carryover, walletRetirementReviewId, lifetimeOwnership: lifetimeOwnership?.preview,
            activeCutoverId,
            migrationAllowed: false as const, destinationApprovalRequired: true as const,
        },
        retirementCandidate: stageRetirement && blockers.size === 0 && retirementContext && walletCarryover ? {
            ...retirementContext, openingMicros: walletCarryover.carryover.provenOpeningMicros,
            grants: walletCarryover.terminalGrants.map(({ id, openingMinor }) => ({ id, openingMinor })),
        } : undefined,
        lifetimeSettlement: !stageRetirement && blockers.size === 0 ? lifetimeOwnership : undefined,
        activeReadiness: {
            readinessObserved: activeCutover && blockers.size === 0 && Boolean(cancellation),
            stageEligible: activeCutover && Boolean(cancellation) && [...blockers].every(deferrable),
            settlementBlockers: activeCutover ? [...blockers].filter(deferrable).sort() : [],
            reviewedCutoverAt: reviewed.proposedCutoverAt.toISOString(), paidThrough: reviewedSource.paidCoverage?.end, cancellation,
        },
    });
    const matchesReview = async () => {
        const latest = await readStripeMigrationBaseline(db, subject, authority);
        return 'checkpointId' in latest && latest.checkpointId === reviewedSource.checkpointId && !latest.blockers.includes('source_changed_during_read');
    };
    if (!await matchesReview()) { blockers.add('source_snapshot_stale'); return result(); }
    const boundary = stageRetirement ? now : reviewed.proposedCutoverAt;
    if (stageRetirement && reviewed.proposedCutoverAt <= now) blockers.add('source_wallet_retirement_needs_future_cutover');
    if (activeCutover) {
        if (reviewedSource.source !== 'subscription' || reviewedSource.sourceContractStatus !== 'active') {
            blockers.add('source_requires_active_recurring_contract');
            return result();
        }
        const paid = reviewedSource.paidCoverage;
        if (!paid || boundary.toISOString() !== paid.end || now < new Date(paid.start) || boundary <= now) {
            blockers.add('source_active_cutover_must_match_current_paid_through');
        }
    } else if (boundary > now || reviewedSource.paidCoverage && boundary < new Date(reviewedSource.paidCoverage.end)) {
        blockers.add('source_paid_cutover_boundary_not_reached');
    }
    const lastLifetimeWindow = reviewedSource.usage.lastWindowEndsAt;
    if (reviewedSource.source === 'lifetime' && lastLifetimeWindow && boundary < new Date(lastLifetimeWindow)) {
        blockers.add('source_lifetime_usage_boundary_not_reached');
    }
    if (reviewedSource.wallet.observedSpendableMicros === null) blockers.add('source_wallet_or_grants_need_transfer_reconciliation');
    const users = db.collection<User>('users');
    const user = await users.findOne({ authSubject: subject }, { projection: { stripeCustomerId: 1, stripeSubscriptionId: 1, stripeCustomerGeneration: 1,
        stripeSubscriptionStatus: 1, billingPaidBasePeriod: 1, billingMigrationWalletRetirement: 1, billingCatalogVersion: 1, billingEntitlement: 1,
        lifetimePurchase: 1, lifetimeUsageSetup: 1, billingMigrationActiveCutover: 1, stripeMetering: 1 } });
    const customer = user?.stripeCustomerId, contract = user?.stripeSubscriptionId, paid = user?.billingPaidBasePeriod;
    if (!customer || !contract || reviewedSource.sourceCustomer !== migrationEvidenceKey('stripe-customer', customer)
        || reviewedSource.sourceContract !== migrationEvidenceKey('stripe-contract', contract)) {
        blockers.add('source_contract_identity_unverified');
        return result();
    }
    let coverage: RemoteReadInput['coverage'];
    let lifetime: StripeLifetimeSource | undefined;
    if (reviewedSource.source === 'lifetime') {
        lifetime = await readReviewedLifetimeOwnership(db, user, subject, customer, reviewedSource.lifetimeOwnership);
        if (!lifetime) {
            blockers.add(reviewedSource.lifetimeOwnership?.proof === 'invoice' ? 'source_lifetime_conversion_ownership_unverified' : 'source_lifetime_checkout_ownership_unverified');
            return result();
        }
    } else if (reviewedSource.source !== 'subscription' || !paid?.invoiceId || !paid.basePriceId
        || reviewedSource.paidCoverage?.receipt !== migrationEvidenceKey('stripe-invoice', paid.invoiceId)
        || reviewedSource.paidCoverage.sourceOffer !== migrationEvidenceKey('stripe-price', paid.basePriceId)) {
        blockers.add('source_contract_has_no_independently_verifiable_recurring_proof');
        return result();
    } else coverage = { invoice: paid.invoiceId, price: paid.basePriceId, startsAt: paid.start.valueOf() / 1000, endsAt: paid.end.valueOf() / 1000 };
    const stagedCutover = user.billingMigrationActiveCutover;
    if (stagedCutover && (stagedCutover.version !== 1 || stagedCutover.sourceCustomerId !== customer || stagedCutover.sourceSubscriptionId !== contract
        || stagedCutover.sourceCustomerGeneration !== (user.stripeCustomerGeneration ?? 0)
        || stagedCutover.sourceScope.provider !== 'stripe' || stagedCutover.sourceScope.merchantAccount !== merchantAccount || stagedCutover.sourceScope.environment !== environment
        || stagedCutover.paidInvoiceId !== coverage?.invoice || stagedCutover.paidThrough.valueOf() !== coverage.endsAt * 1_000)) {
        blockers.add('source_staged_cutover_scope_or_paid_boundary_changed');
        return result();
    }
    const [otherActive, otherErased] = await Promise.all([
        users.countDocuments({ stripeCustomerId: customer, authSubject: { $ne: subject } }),
        db.collection<User>('billing_deleted_accounts').countDocuments({ stripeCustomerId: customer, authSubject: { $ne: subject } }),
    ]);
    if (otherActive || otherErased) { blockers.add('source_customer_linked_to_multiple_accounts'); return result(); }
    const context: RetirementContext = { sourceCustomerId: customer, sourceSubscriptionId: contract, sourceCustomerGeneration: user.stripeCustomerGeneration ?? 0,
        sourceCheckpointId: reviewedSource.checkpointId, sourceScope: { provider: 'stripe', merchantAccount, environment }, proposedCutoverAt: reviewed.proposedCutoverAt,
        reviewId };
    let counts: CollectionEvidence['counts'] = {};
    let remoteGrantBalances: CollectionEvidence['remoteGrantBalances'];
    let walletCarryover: CollectionEvidence['walletCarryover'];
    let walletRetirementReviewId: string | undefined;
    let lifetimeOwnership: CollectionEvidence['lifetimeOwnership'];
    let cancellation: StripeCutoverCancellation | undefined;
    const meters = user.stripeMetering;
    const activeMeterPrices: [string, string] | undefined = meters && meters.subscriptionId === contract
        && meters.storagePriceId && meters.transcriptionPriceId && meters.storagePriceId !== meters.transcriptionPriceId
        ? [meters.storagePriceId, meters.transcriptionPriceId] : undefined;
    try {
        const evidence = await readSourceCollectionEvidence(stripe, { merchantAccount, environment, customer, contract, coverage, lifetime,
            boundary, accountKey: reviewedSource.accountKey, stageRetirement, stagedCutover,
            ...(activeCutover ? { verifyActiveAt: now, activeMeterPrices, knownActiveDeposits: new Set(reviewedSource.wallet.lots.map(lot => lot.depositEvidence)) } : {}),
            knownGrants: new Set(reviewedSource.wallet.lots.flatMap(lot => lot.externalCreditEvidence)),
            walletEvidence: blockers.size ? undefined : reviewedSource.walletEvidence, walletTotals: reviewedSource.wallet });
        evidence.blockers.forEach(code => blockers.add(code));
        counts = evidence.counts;
        remoteGrantBalances = evidence.remoteGrantBalances;
        walletCarryover = evidence.walletCarryover;
        lifetimeOwnership = evidence.lifetimeOwnership;
        if (lifetime?.proof === 'invoice' && lifetimeOwnership && await db.collection('billing_prepaid_topups').findOne({
            customerId: customer, paymentIntentId: lifetimeOwnership.paymentIntentId,
        }, { projection: { _id: 1 } })) {
            blockers.add('source_lifetime_conversion_payment_is_wallet_principal');
            lifetimeOwnership = undefined;
        }
        cancellation = evidence.cancellation;
        if (stageRetirement && !walletCarryover?.carryover.provenOpeningMicros) blockers.add('source_wallet_retirement_needs_proven_positive_balance');
        if (!stageRetirement && walletCarryover?.carryover.provenOpeningMicros) {
            const approval = user.billingMigrationWalletRetirement;
            if (approval && matchesRetirementApproval(approval, context, walletCarryover)) walletRetirementReviewId = approval.reviewId;
            else blockers.add('source_wallet_retirement_requires_migration_fence');
        }
    } catch (error) {
        blockers.add(error instanceof IncompleteProviderRead ? 'source_provider_read_incomplete' : 'source_provider_read_unavailable');
    }
    if (!await matchesReview()) blockers.add('source_snapshot_stale');
    try { await readReviewedStripeMigration(db, subject, reviewId); }
    catch { blockers.add('source_snapshot_stale'); }
    if (blockers.has('source_snapshot_stale')) {
        walletCarryover = undefined;
        walletRetirementReviewId = undefined;
        lifetimeOwnership = undefined;
        cancellation = undefined;
    }
    return result(counts, remoteGrantBalances, walletCarryover, context, walletRetirementReviewId, lifetimeOwnership, cancellation,
        blockers.has('source_snapshot_stale') ? undefined : stagedCutover?.id);
}

export async function previewStripeSourceClearance(db: Db, stripe: Stripe, input: StripeSourceClearanceInput, now = new Date(), authority?: MigrationSnapshotAuthority) {
    return (await readStripeSourceClearance(db, stripe, input, now, 'ended', authority)).preview;
}

export function previewStripeWalletRetirement(db: Db, stripe: Stripe, input: StripeSourceClearanceInput, now: Date, authority?: MigrationSnapshotAuthority) {
    return readStripeSourceClearance(db, stripe, input, now, 'retirement', authority);
}

export function inspectStripeLifetimeSettlement(db: Db, stripe: Stripe, input: StripeSourceClearanceInput, now: Date, authority: MigrationSnapshotAuthority) {
    return readStripeSourceClearance(db, stripe, input, now, 'ended', authority);
}

export async function previewStripeActiveCutover(db: Db, stripe: Stripe, input: StripeSourceClearanceInput, now = new Date(), authority?: MigrationSnapshotAuthority) {
    const result = await readStripeSourceClearance(db, stripe, input, now, 'active_cutover', authority);
    const { version, accountKey, reviewId, sourceCheckpointId, sourceMerchant, environment, observedAt, blockers, counts, migrationAllowed } = result.preview;
    return { version, accountKey, reviewId, sourceCheckpointId, sourceMerchant, environment, observedAt, ...result.activeReadiness,
        blockers, counts, migrationAllowed, endedSourceVerificationRequired: true as const };
}
