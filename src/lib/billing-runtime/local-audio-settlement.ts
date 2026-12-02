import type { Db } from 'mongodb';
import { currentLocalUsagePeriod, settleLocalAudio } from '@/lib/billing/local-usage';
import { ledgerKey, mutateBillingAccount } from './account-ledger';
import { recordMeteredUsage } from './metered-usage-events';

export interface LocalTranscriptionDelivery {
    id: string;
    reservationId?: string;
    consumedSeconds: number;
    includedSeconds?: number;
    acceptedAt: Date;
    readyAt?: Date;
    localUsage: { authSubject: string; contractId: string; periodId: string };
}

export async function settleCanonicalLocalTranscription(subject: string, receipt: LocalTranscriptionDelivery, db?: Db) {
    const context = receipt.localUsage;
    if (context.authSubject !== subject || receipt.reservationId !== receipt.id) throw new Error('Transcription billing owner mismatch.');
    return mutateBillingAccount(subject, async (account, user, database) => {
        const key = ledgerKey(receipt.id), previous = account.receipts[key];
        if (previous) return previous;
        if (await database.collection<{ _id: string }>('billing_usage_receipts').findOne({ _id: key })) return;
        const period = account.localUsage?.periods[context.periodId];
        const reserved = account.localUsage?.audio[key];
        if (period?.contractId !== context.contractId || reserved?.consumedSeconds !== receipt.consumedSeconds
            || reserved.includedSeconds !== receipt.includedSeconds || reserved.acceptedAt.getTime() !== receipt.acceptedAt.getTime()) {
            throw new Error('The accepted local transcription receipt does not match its reservation.');
        }
        const result = settleLocalAudio(account, receipt.id, context.periodId, receipt.readyAt);
        if (period.meteringCustomer && result.quantity > 0) {
            if (!receipt.readyAt) throw new Error('Metered transcription requires its durable delivery timestamp.');
            recordMeteredUsage(account, { subject, customer: period.meteringCustomer, contractId: period.contractId }, {
                kind: 'transcription', sourceId: receipt.id, quantity: result.quantity, occurredAt: receipt.readyAt,
                ...(user.localBilling?.contractId !== period.contractId ? { reviewReason: 'metered_contract_changed' } as const : {}),
            });
        }
        if (user.localBilling?.contractId === context.contractId) {
            const current = currentLocalUsagePeriod(account, user.localBilling);
            if (current?.id === context.periodId) user.transcriptionUsed = current.consumedSeconds;
        }
        return account.receipts[key] = {
            id: receipt.id, consumedSeconds: result.consumedSeconds, includedSeconds: result.includedSeconds,
            chargedMicros: result.chargedMicros, acceptedAt: result.acceptedAt, periodId: result.periodId,
            exactChargeAtoms: result.exactChargeAtoms, localContractId: context.contractId,
        };
    }, db);
}
