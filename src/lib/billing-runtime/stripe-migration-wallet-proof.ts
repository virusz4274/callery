import type Stripe from 'stripe';
import { invoiceLinePriceId } from '@/lib/stripe/objects';
import { migrationEvidenceKey, type MigrationWalletEvidence } from './migration-baseline';

interface WalletProofInput {
    accountKey: string;
    customer: string;
    live: boolean;
    boundarySeconds: number;
    evidence: MigrationWalletEvidence;
    grants: Stripe.Billing.CreditGrant[];
    balances: ReadonlyMap<string, { availableMinor: number; ledgerMinor: number }>;
    stageRetirement: boolean;
    intents: Stripe.PaymentIntent[];
    charges: Stripe.Charge[];
    invoices: Stripe.Invoice[];
    totals: { fundedMicros: number; spentMicros: number; heldMicros: number; observedSpendableMicros: number | null };
}

const id = (value: string | { id: string } | null | undefined) => typeof value === 'string' ? value : value?.id;
const minor = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const owned = (subject: string | undefined, accountKey: string) => !!subject && migrationEvidenceKey('account', subject) === accountKey;
const grantRetiredAt = (grant: Stripe.Billing.CreditGrant) => grant.voided_at ?? grant.expires_at;

export async function proveRetiredStripeWallet(stripe: Stripe, input: WalletProofInput, collect: <T>(rows: AsyncIterable<T>, limit?: number) => Promise<T[]>) {
    const { evidence, grants, accountKey, boundarySeconds, live, totals } = input;
    if (!evidence.deposits.length || totals.observedSpendableMicros === null || totals.heldMicros !== 0 || evidence.invoicedUsage.length > 100) return;
    const byGrant = new Map(grants.map(grant => [migrationEvidenceKey('stripe-grant', grant.id), grant]));
    const usedGrants = new Set<string>(), usedTransactions = new Set<string>(), usedCharges = new Set<string>();
    const usage = new Map<string, { invoice: string; amountMinor: number }>();
    const terminalGrants: { id: string; openingMinor: number; retiredAt?: number }[] = [];
    let principalMinor = 0, spentMinor = 0, openingMinor = 0;

    for (const deposit of evidence.deposits) {
        const [original] = deposit.grants;
        const intent = input.intents.find(row => migrationEvidenceKey('stripe-deposit', row.id) === deposit.depositEvidence);
        const charge = input.charges.find(row => row.id === id(intent?.latest_charge));
        const amount = original?.issuedMinor, attempt = intent?.metadata?.topupAttemptId;
        if (!minor(amount) || !amount || !intent || !attempt || !owned(intent.metadata.authSubject, accountKey) || intent.metadata.purpose !== 'usage_topup'
            || migrationEvidenceKey('stripe-topup', attempt) !== deposit.attemptEvidence || intent.status !== 'succeeded'
            || !minor(intent.created) || intent.created > boundarySeconds || intent.currency !== 'usd' || intent.amount !== amount || intent.amount_received !== amount
            || !charge || usedCharges.has(charge.id) || !minor(charge.created) || charge.created > boundarySeconds
            || charge.status !== 'succeeded' || !charge.paid || !charge.captured || charge.currency !== 'usd'
            || charge.amount !== amount || charge.amount_captured !== amount || id(charge.payment_intent) !== intent.id
            || charge.refunded || charge.amount_refunded || charge.disputed) return;
        usedCharges.add(charge.id);
        principalMinor += amount;
        let lotSpent = 0, previousRetirement = 0;

        for (const [index, expected] of deposit.grants.entries()) {
            const grant = byGrant.get(expected.evidence), next = deposit.grants[index + 1], previous = deposit.grants[index - 1];
            if (!grant || usedGrants.has(grant.id) || grant.category !== 'paid' || grant.amount.monetary?.currency !== 'usd'
                || grant.amount.monetary.value !== expected.issuedMinor || !owned(grant.metadata?.authSubject, accountKey)) return;
            const retiredAt = grantRetiredAt(grant);
            const effectiveAt = grant.effective_at ?? grant.created;
            if (!minor(grant.created) || grant.created < previousRetirement || !minor(effectiveAt) || effectiveAt < grant.created
                || effectiveAt > boundarySeconds || retiredAt != null && (!minor(retiredAt) || retiredAt < effectiveAt)) return;
            const retiredByBoundary = retiredAt != null && retiredAt <= boundarySeconds;
            const requiresActiveGrant = input.stageRetirement && !next;
            if (requiresActiveGrant ? retiredByBoundary || grant.voided_at != null : !retiredByBoundary) return;
            const balance = input.balances.get(grant.id);
            if (!balance) return;
            if (!index && (grant.metadata.topupAttemptId !== attempt || grant.metadata.paymentIntentId !== intent.id)) return;
            if (index && (!grant.metadata.usageGrantTransferId || !grant.metadata.originalGrantId || !grant.metadata.fromGrantId || !previous
                || migrationEvidenceKey('stripe-grant-transfer', grant.metadata.usageGrantTransferId) !== expected.transferEvidence
                || migrationEvidenceKey('stripe-grant', grant.metadata.originalGrantId) !== original.evidence
                || migrationEvidenceKey('stripe-grant', grant.metadata.fromGrantId) !== previous.evidence)) return;
            usedGrants.add(grant.id);
            const transactions = await collect(stripe.billing.creditBalanceTransactions.list({ customer: input.customer, credit_grant: grant.id, limit: 100 }));
            let issued = 0, applied = 0, retired = 0, issuanceCount = 0;
            for (const row of transactions) {
                if (!row.id || usedTransactions.has(row.id) || id(row.credit_grant) !== grant.id || row.livemode !== live
                    || !minor(row.created) || !minor(row.effective_at) || row.created < grant.created || row.effective_at < effectiveAt
                    || row.created > boundarySeconds || row.effective_at > boundarySeconds) return;
                usedTransactions.add(row.id);
                const move = row.type === 'credit' && !row.debit ? row.credit : row.type === 'debit' && !row.credit ? row.debit : null;
                const value = move?.amount.monetary;
                if (value?.currency !== 'usd' || !minor(value.value) || !value.value) return;
                if (row.type === 'credit' && row.credit?.type === 'credits_granted') {
                    issued += value.value;
                    issuanceCount++;
                } else if (row.type === 'debit' && row.debit?.type === 'credits_applied') {
                    const application = row.debit.credits_applied, invoice = application && id(application.invoice);
                    const line = application?.invoice_line_item;
                    if (!invoice || !line || retiredByBoundary && row.effective_at > retiredAt) return;
                    const prior = usage.get(line);
                    if (prior && prior.invoice !== invoice) return;
                    usage.set(line, { invoice, amountMinor: (prior?.amountMinor ?? 0) + value.value });
                    applied += value.value;
                } else if (retiredByBoundary && row.type === 'debit' && row.debit?.type === (grant.voided_at ? 'credits_voided' : 'credits_expired')) {
                    if (row.effective_at < retiredAt) return;
                    retired += value.value;
                } else return;
            }
            const remaining = issued - applied;
            if (issuanceCount !== 1 || issued !== expected.issuedMinor || !minor(applied) || !minor(retired) || !minor(remaining)
                || grant.voided_at && applied > 0 || next && (grant.voided_at || retired !== next.issuedMinor)
                || retiredByBoundary && (remaining !== retired || balance.availableMinor !== 0 || balance.ledgerMinor !== 0)
                || !retiredByBoundary && (retired !== 0 || balance.availableMinor !== remaining || balance.ledgerMinor !== remaining)) return;
            previousRetirement = retiredByBoundary ? retiredAt : previousRetirement;
            lotSpent += applied;
            if (!next) {
                terminalGrants.push({ id: grant.id, openingMinor: remaining, ...(retiredByBoundary ? { retiredAt } : {}) });
                openingMinor += remaining;
            }
        }
        if (!minor(lotSpent * 10_000) || lotSpent * 10_000 !== deposit.spentMicros) return;
        spentMinor += lotSpent;
    }
    if (usedGrants.size !== grants.length || usage.size !== evidence.invoicedUsage.length
        || !minor(principalMinor * 10_000) || principalMinor * 10_000 !== totals.fundedMicros
        || !minor(spentMinor * 10_000) || spentMinor * 10_000 !== totals.spentMicros
        || !minor(openingMinor * 10_000) || openingMinor * 10_000 !== totals.observedSpendableMicros) return;

    const invoiceLines = new Map<string, Stripe.InvoiceLineItem[]>();
    const prices = new Map<string, boolean>();
    const expectedByLine = new Map(evidence.invoicedUsage.map(row => [row.lineEvidence, row]));
    for (const [lineId, application] of usage) {
        const expected = expectedByLine.get(migrationEvidenceKey('stripe-invoice-line', lineId));
        const invoice = input.invoices.find(row => row.id === application.invoice);
        if (!expected || !invoice || invoice.status !== 'paid' || invoice.currency !== 'usd' || invoice.amount_remaining !== 0
            || invoice.pre_payment_credit_notes_amount || invoice.post_payment_credit_notes_amount
            || expected.invoiceEvidence !== migrationEvidenceKey('stripe-invoice', invoice.id) || application.amountMinor !== expected.appliedMinor) return;
        if (!invoiceLines.has(invoice.id)) invoiceLines.set(invoice.id, await collect(stripe.invoices.listLineItems(invoice.id, { limit: 100 })));
        const lines = invoiceLines.get(invoice.id)!.filter(row => row.id === lineId), [line] = lines;
        const priceId = line && invoiceLinePriceId(line);
        if (lines.length !== 1 || !priceId || line.currency !== 'usd' || line.period.end > boundarySeconds
            || (line.subtotal ?? line.amount) !== application.amountMinor || (line.discount_amounts || []).some(row => row.amount > 0)) return;
        if (!prices.has(priceId)) {
            const price = await stripe.prices.retrieve(priceId);
            prices.set(priceId, price.id === priceId && price.livemode === live && price.currency === 'usd' && price.recurring?.usage_type === 'metered' && Boolean(price.recurring.meter));
        }
        if (!prices.get(priceId)) return;
    }
    return { carryover: { verifiedCashPrincipalMicros: principalMinor * 10_000, settledMeterDebitsMicros: spentMinor * 10_000,
        provenOpeningMicros: openingMinor * 10_000, purchaseCount: evidence.deposits.length, grantCount: usedGrants.size },
        terminalGrants: terminalGrants.sort((left, right) => left.id.localeCompare(right.id)) };
}
