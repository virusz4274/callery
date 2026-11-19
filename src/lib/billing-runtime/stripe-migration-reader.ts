import { isDeepStrictEqual } from 'node:util';
import type { Db } from 'mongodb';
import type { User } from '@/lib/db/types';
import type { GrantTransfer } from '@/lib/stripe/grant-transfer';
import type { PrepaidTopup } from '@/lib/stripe/prepaid-topup';
import type { BillingAccount, FundingLot, UsagePeriod } from './account-ledger';
import { buildMigrationBaseline, migrationEvidenceKey, type MigrationSourceAccount, type MigrationWalletEvidence } from './migration-baseline';
import { hasEndedLifetimeUsageSetup } from './stripe-lifetime-ownership';

const iso = (date?: Date | null) => date instanceof Date && Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
const key = (kind: string, id?: string) => id ? migrationEvidenceKey(kind, id) : undefined;
const pendingOperation = ['quoted', 'scheduled', 'draining', 'applying', 'awaiting_payment', 'needs_review'];
const fields = ['updatedAt', 'billingAccount', 'billingEntitlement', 'localBilling', 'stripeCustomerId', 'stripeCustomerGeneration', 'stripeSubscriptionId',
    'billingPaidBasePeriod', 'billingOperation', 'pendingCheckout', 'billingSchedule', 'lifetimePurchase', 'lifetimeUsageSetup', 'billingReview', 'billingRecovery',
    'billingProviderSelection', 'billingMigration', 'billingMigrationWalletRetirement', 'billingMigrationActiveCutover', 'stripeSubscriptionStatus', 'stripePaymentIssues', 'stripeBillingLease', 'automaticTopup',
    'stripeCustomerSync', 'billingGrantTransfer', 'billingUsagePriceRollout', 'usageBillingBootstrap', 'trialEndsAt', 'planKey', 'billingUsageCatalogVersion', 'billingCatalogVersion',
    'storageUsed', 'storagePeakUsed', 'storageAllocation', 'transcriptionUsed', 'transcriptionAllocation', 'uploadReservations', 'disabled', 'softDelete', 'stripeMetering'] as const;
const projection = Object.fromEntries(fields.map(field => [field, 1]));

function walletEvidence(lots: FundingLot[], attempts: Map<string, PrepaidTopup>, transfers: GrantTransfer[], account: BillingAccount | undefined,
    customer: string | undefined, generation: number): MigrationWalletEvidence | undefined {
    const evidence: MigrationWalletEvidence = { deposits: [], invoicedUsage: [] };
    const visitedTransfers = new Set<string>(), usedPayments = new Set<string>(), usedGrants = new Set<string>(), usedLines = new Set<string>();
    if (!account || !customer || lots.length > 50 || transfers.length > 50) return;
    for (const lot of lots) {
        const original = attempts.get(lot.reference);
        if (!original?._id || original.state !== 'complete' || !original.paymentIntentId || original.currency !== 'usd'
            || original.customerId !== customer || !Number.isSafeInteger(original.amountMinor) || original.amountMinor <= 0
            || original.amountMinor * 10_000 !== lot.amountMicros || usedPayments.has(original.paymentIntentId)
            || lot.creditedMicros !== 0 || lot.revokedMicros || lot.reversalReceipts?.length) return;
        usedPayments.add(original.paymentIntentId);
        const grants: MigrationWalletEvidence['deposits'][number]['grants'] = [];
        let current: string | undefined = lot.reference, issuedMinor = original.amountMinor, via: string | undefined;
        while (current) {
            if (usedGrants.has(current) || grants.length >= 50) return;
            usedGrants.add(current);
            grants.push({ evidence: migrationEvidenceKey('stripe-grant', current), issuedMinor, ...(via ? { transferEvidence: via } : {}) });
            const successors = transfers.filter(row => row.fromGrantId === current);
            if (!successors.length) break;
            const [next] = successors;
            if (successors.length > 1 || next.state !== 'ready' || next.originalLotId !== lot.id || next.originalGrantId !== lot.reference
                || next.customerId !== customer || next.generation !== generation || next.sourceAmountMinor !== issuedMinor
                || !next._id || !next.expiredAt || !next.expiryRequestedAt || !Number.isSafeInteger(next.replacementAmountMinor)
                || next.replacementAmountMinor! < 0 || next.replacementAmountMinor! > issuedMinor
                || Boolean(next.replacementGrantId) !== Boolean(next.replacementAmountMinor)) return;
            visitedTransfers.add(next._id);
            current = next.replacementGrantId;
            issuedMinor = next.replacementAmountMinor!;
            via = migrationEvidenceKey('stripe-grant-transfer', next._id);
        }
        evidence.deposits.push({ depositEvidence: migrationEvidenceKey('stripe-deposit', original.paymentIntentId),
            attemptEvidence: migrationEvidenceKey('stripe-topup', original._id), spentMicros: lot.spentMicros ?? 0, grants });
    }
    if (visitedTransfers.size !== transfers.length || usedGrants.size > 50) return;
    let invoiceMinor = 0;
    for (const row of Object.values(account.invoiceReconciliations || {})) {
        if (!row.invoiceId || !row.lineId || !Number.isSafeInteger(row.grantDebitsMinor) || row.grantDebitsMinor < 0) return;
        const lineEvidence = migrationEvidenceKey('stripe-invoice-line', row.lineId);
        if (usedLines.has(lineEvidence)) return;
        usedLines.add(lineEvidence);
        if (!row.grantDebitsMinor) continue;
        invoiceMinor += row.grantDebitsMinor;
        evidence.invoicedUsage.push({ invoiceEvidence: migrationEvidenceKey('stripe-invoice', row.invoiceId), lineEvidence, appliedMinor: row.grantDebitsMinor });
    }
    if (!Number.isSafeInteger(invoiceMinor * 10_000) || invoiceMinor * 10_000 !== account.prepaidSpentMicros) return;
    evidence.deposits.sort((left, right) => left.depositEvidence.localeCompare(right.depositEvidence));
    evidence.invoicedUsage.sort((left, right) => left.lineEvidence.localeCompare(right.lineEvidence));
    return evidence;
}

export interface MigrationSnapshotAuthority { billingLeaseOwner?: string; authorizationId?: string }

export async function readStripeMigrationBaseline(db: Db, subject: string, authority: MigrationSnapshotAuthority = {}) {
    const accountKey = migrationEvidenceKey('account', subject);
    const users = db.collection<User & { stripeCustomerSync?: unknown }>('users');
    const user = await users.findOne({ authSubject: subject }, { projection });
    if (!user) return { accountKey, unavailable: 'account_not_found' as const };
    const billing = user.billingAccount;
    const blockers = new Set<string>();
    const source = user.billingEntitlement?.source ?? 'unknown';
    const local = user.localBilling;
    const owned = user.stripeCustomerId;
    const prepaid = Object.values(billing?.fundingLots || {}).filter(lot => lot.kind === 'prepaid');
    const byAccount = { authSubject: subject };
    const [transfers, topups, operations, pendingMeters, settlements, creditReviews, grantOperations, rollouts, archivedReceipts, archivedPeriods] = await Promise.all([
        db.collection<GrantTransfer>('billing_grant_transfers').find(byAccount).limit(1001).toArray(),
        db.collection<PrepaidTopup>('billing_prepaid_topups').find(byAccount).limit(1001).toArray(),
        db.collection('billing_operations').countDocuments({ ...byAccount, state: { $in: pendingOperation } }),
        db.collection('usage_events').countDocuments({ ...byAccount, value: { $gt: 0 },
            $or: [{ state: { $ne: 'billed' } }, { pending: true }, { processingStatus: 'needs_review' }] }),
        db.collection<{ _id: string }>('billing_settlements').countDocuments({ _id: subject, state: { $ne: 'settled' } }),
        db.collection('billing_credit_note_reviews').countDocuments({ ...byAccount, state: { $ne: 'resolved' } }),
        db.collection('billing_grant_scope_operations').countDocuments({ ...byAccount, state: { $ne: 'ready' } }),
        db.collection('billing_usage_price_rollouts').countDocuments({ ...byAccount, state: { $nin: ['applied', 'canceled'] } }),
        db.collection('billing_usage_receipts').countDocuments(byAccount),
        db.collection<{ data: UsagePeriod }>('billing_financial_archive').find({ ...byAccount, kind: 'period' }).limit(1001).toArray(),
    ]);
    if (transfers.length > 1000 || topups.length > 1000 || archivedPeriods.length > 1000) blockers.add('source_lineage_read_bound_exceeded');
    const grantFundings = new Map(topups.flatMap(topup => topup.creditGrantId ? [[topup.creditGrantId, topup] as const] : []));
    if (grantFundings.size !== topups.filter(topup => topup.creditGrantId).length) blockers.add('source_grant_provenance_conflict');
    const originalGrants = new Set(prepaid.map(lot => lot.reference));
    const grantOwners = new Map<string, string>();
    function rememberGrant(grant: string, root: string) {
        if (!grant || (grantOwners.has(grant) && grantOwners.get(grant) !== root)) blockers.add('source_grant_provenance_conflict');
        grantOwners.set(grant, root);
    }
    for (const grant of originalGrants) rememberGrant(grant, grant);
    for (const row of transfers) {
        if (row.customerId !== owned || !originalGrants.has(row.originalGrantId) || !prepaid.some(lot => lot.id === row.originalLotId && lot.reference === row.originalGrantId)) {
            blockers.add('source_grant_provenance_conflict');
        }
        rememberGrant(row.fromGrantId, row.originalGrantId);
        if (row.replacementGrantId) rememberGrant(row.replacementGrantId, row.originalGrantId);
    }
    const lots = prepaid.map(lot => {
        const receipt = grantFundings.get(lot.reference);
        if (lot.source === 'stripe' || lot.id.startsWith('stripe-credit-grant:')) {
            if (!receipt?.paymentIntentId || receipt.customerId !== owned || receipt.amountMinor * 10_000 !== lot.amountMicros) blockers.add('source_deposit_proof_missing');
        } else blockers.add('source_deposit_proof_missing');
        const externalCreditEvidence = Array.from(grantOwners).flatMap(([grant, root]) => root === lot.reference ? [migrationEvidenceKey('stripe-grant', grant)] : []);
        return { id: migrationEvidenceKey('lot', lot.id), depositEvidence: migrationEvidenceKey('stripe-deposit', receipt?.paymentIntentId ?? lot.reference),
            principalMicros: lot.amountMicros, spentMicros: lot.spentMicros ?? 0, revokedMicros: lot.revokedMicros ?? 0, externalCreditEvidence };
    });
    for (const topup of topups) if (topup.state === 'complete' && (!topup.creditGrantId || !originalGrants.has(topup.creditGrantId))) blockers.add('unmatched_source_deposit');
    const verifiedWalletProvenance = prepaid.length ? walletEvidence(prepaid, grantFundings, transfers, billing, owned, user.stripeCustomerGeneration ?? 0) : undefined;
    if (prepaid.length && !verifiedWalletProvenance) blockers.add('source_wallet_chain_or_invoice_history_incomplete');
    const active = billing?.currentPeriodId ? billing.periods[billing.currentPeriodId] : undefined;
    const metering = user.stripeSubscriptionStatus === 'active' ? user.stripeMetering : undefined;
    const paid = user.billingPaidBasePeriod, lifetime = user.lifetimePurchase, lifetimeUsage = user.lifetimeUsageSetup;
    const start = iso(paid?.start), end = iso(paid?.end), purchaseDate = iso(lifetime?.purchasedAt);
    const ownedPaidProof = paid && start && end && start < end && owned && paid.customerId === owned && paid.subscriptionId === user.stripeSubscriptionId
        && paid.customerGeneration === (user.stripeCustomerGeneration ?? 0) && paid.invoiceId;
    const activeReservations = Object.values(billing?.reservations || {}).filter(row => row.state === 'reserved').length;
    const periods = new Map(archivedPeriods.map(row => [row.data.id, row.data]));
    for (const period of Object.values(billing?.periods || {})) periods.set(period.id, period);
    let lastLifetimeWindow: string | undefined;
    if (source === 'lifetime') for (const period of periods.values()) {
        const startsAt = iso(period.start), endsAt = iso(period.end);
        if (!startsAt || !endsAt || startsAt >= endsAt) blockers.add('source_lifetime_usage_window_unverified');
        else if (!lastLifetimeWindow || endsAt > lastLifetimeWindow) lastLifetimeWindow = endsAt;
    }
    const uninvoicedUsagePeriods = [...periods.values()].filter(period => {
        const buckets = Object.values(period.usageAmounts || {});
        if (!buckets.length) return Boolean(period.storageChargedMicros || period.transcriptionChargedMicros);
        return buckets.some(bucket => bucket.settledExactAtoms !== bucket.invoicedExactAtoms || bucket.roundingReservedMicros !== 0);
    }).length;
    const checkpoints = {
        acceptedWork: activeReservations + Object.values(billing?.localUsage?.audio || {}).filter(row => row.state === 'reserved').length + Object.keys(user.uploadReservations || {}).length,
        unsettledLedgerOutbox: Object.keys(billing?.outbox || {}).length,
        pendingMeters, uninvoicedUsagePeriods, settlements, creditReviews,
        grantOperations: Math.max(grantOperations, Number(Boolean(user.billingGrantTransfer))),
        priceRollouts: Math.max(rollouts, Number(Boolean(user.billingUsagePriceRollout && !['applied', 'canceled'].includes(user.billingUsagePriceRollout.state)))),
        pendingTopUps: topups.filter(row => !['complete', 'failed'].includes(row.state)).length,
        pendingGrantTransfers: transfers.filter(row => row.state !== 'ready').length,
        planChanges: Math.max(operations, Number(Boolean(user.billingOperation && pendingOperation.includes(user.billingOperation.state)))),
        pendingCheckout: Number(Boolean(user.pendingCheckout && !['expired', 'failed'].includes(user.pendingCheckout.phase))),
        pendingCustomerSync: Number(Boolean(user.stripeCustomerSync)),
        pendingUsageBootstrap: Number(Boolean(user.usageBillingBootstrap && user.usageBillingBootstrap.state !== 'ready')),
        pendingLifetimeSetup: Number(Boolean(lifetimeUsage && lifetimeUsage.state !== 'ready' && !hasEndedLifetimeUsageSetup(user))),
        pendingPlanCredits: Object.values(billing?.planCreditReservations || {}).filter(row => row.state === 'reserved').length,
        pendingSchedule: Number(Boolean(user.billingSchedule)),
        actualPaymentIssues: Object.keys(user.stripePaymentIssues || {}).length,
    };
    Object.entries(checkpoints).forEach(([name, count]) => { if (count) blockers.add(name); });
    if (prepaid.length) blockers.add('source_credit_eligibility_and_retirement_unverified');
    if (user.automaticTopup?.enabled) blockers.add('source_automatic_purchase_enabled');
    if (user.billingReview || billing?.costReview || user.billingRecovery?.localReason || user.billingRecovery?.purgingAt || user.billingRecovery?.purgedAt) blockers.add('source_review_required');
    if (user.stripeBillingLease?.until && user.stripeBillingLease.until > new Date() && user.stripeBillingLease.owner !== authority.billingLeaseOwner) blockers.add('source_account_busy');
    if (user.disabled || user.softDelete?.isDeleted) blockers.add('source_account_unavailable');
    const ownedMigrationRoute = user.billingMigration?.state === 'authorized' && user.billingMigration.authorizationId === authority.authorizationId;
    if (local || user.billingProviderSelection && !ownedMigrationRoute) blockers.add('provider_selection_already_claimed');
    if (source === 'subscription') blockers.add('source_renewal_and_discounts_unverified');
    const after = await users.findOne({ authSubject: subject }, { projection });
    const withoutLeaseHeartbeat = (row: typeof user | null) => row && row.stripeBillingLease?.owner === authority.billingLeaseOwner
        ? { ...row, stripeBillingLease: undefined } : row;
    if (!isDeepStrictEqual(withoutLeaseHeartbeat(user), withoutLeaseHeartbeat(after))) blockers.add('source_changed_during_read');

    return buildMigrationBaseline({ accountKey, provider: 'stripe', source, planKey: user.planKey, sourceContractStatus: user.stripeSubscriptionStatus,
        sourceLedgerRevision: billing?.revision,
        sourceCustomer: key('stripe-customer', owned), sourceContract: key('stripe-contract', user.stripeSubscriptionId),
        paidCoverage: ownedPaidProof ? { start: start!, end: end!, receipt: migrationEvidenceKey('stripe-invoice', paid.invoiceId), sourceOffer: key('stripe-price', paid.basePriceId) } : undefined,
        lifetimeOwnership: purchaseDate && lifetime?.checkoutSessionId ? {
            purchasedAt: purchaseDate, receipt: migrationEvidenceKey('stripe-lifetime', lifetime.checkoutSessionId), proof: lifetime.proof,
            payment: key('stripe-lifetime-payment', lifetime.paymentIntentId), sourceOffer: key('stripe-price', lifetime.priceId),
            entitlementReceipt: key('stripe-lifetime-entitlement', user.billingEntitlement?.reference),
            catalogVersion: user.billingCatalogVersion,
            ...(lifetime.proof === 'invoice' ? { conversionInvoice: key('stripe-invoice', lifetime.invoiceId),
                conversionOperation: key('stripe-lifetime-conversion', lifetime.operationId) } : {}),
            usage: lifetimeUsage?.priceIds.storage && lifetimeUsage.priceIds.transcription ? { generation: lifetimeUsage.generation ?? 0,
                storagePrice: migrationEvidenceKey('stripe-price', lifetimeUsage.priceIds.storage),
                transcriptionPrice: migrationEvidenceKey('stripe-price', lifetimeUsage.priceIds.transcription) } : undefined,
        } : undefined,
        trialExpiry: iso(user.trialEndsAt),
        usage: { startsAt: iso(active?.start), endsAt: iso(active?.end), lastWindowEndsAt: lastLifetimeWindow,
            sourceMetering: metering?.storagePriceId && metering.transcriptionPriceId ? {
                storage: migrationEvidenceKey('stripe-price', metering.storagePriceId),
                transcription: migrationEvidenceKey('stripe-price', metering.transcriptionPriceId),
            } : undefined, storageBytes: user.storageUsed,
            storagePeakBytes: active?.storagePeakBytes ?? user.storagePeakUsed, storageAllowanceBytes: user.storageAllocation,
            weightedSeconds: active?.consumedSeconds ?? user.transcriptionUsed, includedWeightedSeconds: active?.includedConsumedSeconds,
            transcriptionAllowanceSeconds: user.transcriptionAllocation, tariffVersion: user.billingUsageCatalogVersion ?? active?.tariffVersion },
        wallet: { fundedMicros: billing?.prepaidFundedMicros ?? 0, spentMicros: billing?.prepaidSpentMicros ?? 0, heldMicros: billing?.prepaidReservedMicros ?? 0, lots },
        walletEvidence: verifiedWalletProvenance, checkpoints: { ...checkpoints, archivedReceipts }, blockers: [...blockers],
    } satisfies MigrationSourceAccount);
}
