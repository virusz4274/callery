import { createHash } from 'node:crypto';

export interface MigrationWalletLot {
    id: string;
    depositEvidence: string;
    principalMicros: number;
    revokedMicros: number;
    spentMicros: number;
    externalCreditEvidence: string[];
}

export interface MigrationWalletEvidence {
    deposits: {
        depositEvidence: string;
        attemptEvidence: string;
        spentMicros: number;
        grants: { evidence: string; issuedMinor: number; transferEvidence?: string }[];
    }[];
    invoicedUsage: { invoiceEvidence: string; lineEvidence: string; appliedMinor: number }[];
}

export interface MigrationSourceAccount {
    accountKey: string;
    provider: string;
    source: 'subscription' | 'lifetime' | 'admin' | 'trial' | 'unknown';
    planKey: string;
    sourceCustomer?: string;
    sourceContract?: string;
    sourceContractStatus?: string;
    sourceLedgerRevision?: number;
    paidCoverage?: { start: string; end: string; receipt: string; sourceOffer?: string };
    lifetimeOwnership?: { purchasedAt: string; receipt: string; proof?: 'checkout' | 'invoice'; payment?: string; sourceOffer?: string; entitlementReceipt?: string;
        catalogVersion?: string; conversionInvoice?: string; conversionOperation?: string;
        usage?: { generation: number; storagePrice: string; transcriptionPrice: string } };
    trialExpiry?: string;
    usage: { startsAt?: string; endsAt?: string; lastWindowEndsAt?: string; sourceMetering?: { storage: string; transcription: string };
        storageBytes: number; storagePeakBytes: number;
        storageAllowanceBytes: number; weightedSeconds: number; includedWeightedSeconds?: number; transcriptionAllowanceSeconds: number; tariffVersion?: string };
    wallet: { fundedMicros: number; spentMicros: number; heldMicros: number; lots: MigrationWalletLot[] };
    walletEvidence?: MigrationWalletEvidence;
    checkpoints: Record<string, number>;
    /** Presence of a source operation, or a reason why its evidence cannot be classified. */
    blockers: string[];
}

export function migrationEvidenceKey(kind: string, value: string): string {
    return createHash('sha256').update(JSON.stringify([kind, value])).digest('hex');
}

/** Reconstruct one wallet and retain remote credit references as provenance only. */
export function buildMigrationBaseline(account: MigrationSourceAccount) {
    const blockers = new Set(account.blockers);
    const { fundedMicros, spentMicros, heldMicros, lots } = account.wallet;
    const amounts = [fundedMicros, spentMicros, heldMicros, ...lots.flatMap(lot => [lot.principalMicros, lot.revokedMicros, lot.spentMicros])];
    const netPrincipalMicros = lots.reduce((sum, lot) => sum + lot.principalMicros - lot.revokedMicros, 0);
    const recordedLotDebits = lots.reduce((sum, lot) => sum + lot.spentMicros, 0);
    const uniqueDeposits = new Set(lots.map(lot => lot.depositEvidence));
    const credits = lots.flatMap(lot => [...new Set(lot.externalCreditEvidence)]);
    const availableMicros = fundedMicros - spentMicros - heldMicros;
    const balanced = amounts.every(amount => Number.isSafeInteger(amount) && amount >= 0)
        && Number.isSafeInteger(netPrincipalMicros) && netPrincipalMicros === fundedMicros
        && Number.isSafeInteger(recordedLotDebits) && recordedLotDebits === spentMicros
        && lots.every(lot => lot.spentMicros + lot.revokedMicros <= lot.principalMicros)
        && availableMicros >= 0 && uniqueDeposits.size === lots.length && new Set(credits).size === credits.length;
    if (!balanced) blockers.add('wallet_provenance_mismatch');
    if (heldMicros > 0) blockers.add('held_wallet_credit');
    if (account.source === 'subscription' && !account.paidCoverage) blockers.add('authoritative_paid_coverage_missing');
    if (account.source === 'lifetime' && !account.lifetimeOwnership) blockers.add('lifetime_ownership_missing');
    if (account.source === 'unknown') blockers.add('source_entitlement_unclassified');
    if (account.source === 'lifetime' || account.source === 'subscription' || lots.length) blockers.add('provider_settlement_verification_required');
    const normalized = { ...account, blockers: [...blockers].sort(),
        checkpoints: Object.fromEntries(Object.entries(account.checkpoints).sort(([a], [b]) => a.localeCompare(b))),
        wallet: { fundedMicros, spentMicros, heldMicros, netPrincipalMicros, recordedLotDebits,
            observedSpendableMicros: balanced ? availableMicros : null, externalCreditsCountedAsPrincipalMicros: 0,
            lots: [...lots].sort((a, b) => a.id.localeCompare(b.id)).map(lot => ({ ...lot, externalCreditEvidence: [...new Set(lot.externalCreditEvidence)].sort() })),
        },
    };
    return { version: 1 as const, migrationAllowed: false as const,
        checkpointId: migrationEvidenceKey('billing-migration-v1', JSON.stringify(normalized)), ...normalized };
}
