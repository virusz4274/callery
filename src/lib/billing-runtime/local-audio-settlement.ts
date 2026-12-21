import type { Db } from 'mongodb';
import { currentLocalUsagePeriod, releaseLocalAudio, settleLocalAudio, type LocalAudioSettlement } from '@/lib/billing/local-usage';
import { ledgerKey, mutateBillingAccount, type BillingAccount } from './account-ledger';

export interface LocalTranscriptionDelivery {
    id: string;
    reservationId?: string;
    consumedSeconds: number;
    includedSeconds?: number;
    acceptedAt: Date;
    readyAt?: Date;
    localUsage: { authSubject: string; contractId: string; periodId: string };
}

function recordSettlements(account: BillingAccount, results: LocalAudioSettlement[]) {
    for (const result of results) account.receipts[ledgerKey(result.id)] = result;
}

export function releaseLocalTranscription(account: BillingAccount, id: string) {
    recordSettlements(account, releaseLocalAudio(account, id));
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
        recordSettlements(account, settleLocalAudio(account, receipt.id, context.periodId, receipt.readyAt));
        if (user.localBilling?.contractId === context.contractId) {
            const current = currentLocalUsagePeriod(account, user.localBilling);
            if (current?.id === context.periodId) user.transcriptionUsed = current.consumedSeconds;
        }
        return account.receipts[key] ?? reserved.delivery;
    }, db);
}
