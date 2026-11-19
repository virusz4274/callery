import type { Db } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { billingEnabled } from '@/lib/config';
import { incrementTranscriptionUsed } from '@/lib/db/users/usage';
import { settleCanonicalTranscription } from './transcription-receipt';

/** The recording result is the source outbox; recover a crash between saving successful audio and financial settlement. */
export async function repairTranscriptionReceipts(database?: Db, limit = 50): Promise<number> {
    if (!billingEnabled()) return 0;
    const db = database || await getMongoDb(); let count = 0;
    const now = new Date();
    for await (const recording of db.collection<Recording>(Collections.RECORDINGS).find({
        'transcriptionReceipt.readyAt': { $exists: true }, 'transcriptionReceipt.queuedAt': { $exists: false },
        $or: [{ 'transcriptionSettlementRepair.retryAt': { $exists: false } }, { 'transcriptionSettlementRepair.retryAt': { $lte: now } }],
    }).sort({ 'transcriptionSettlementRepair.checkedAt': 1, _id: 1 }).limit(limit)) {
        const receipt = recording.transcriptionReceipt!;
        const fence = { _id: recording._id, 'transcriptionReceipt.id': receipt.id, 'transcriptionReceipt.queuedAt': { $exists: false } };
        try {
            const retailOnly = receipt.accountingMode === 'retail_only' || Boolean(receipt.executionPolicy);
            const deliveredThisReceipt = recording.transcriptionUsageReportId === receipt.id;
            const deliveredLegacy = !retailOnly && Boolean(recording.transcriptionUsageReportedAt || recording.transcriptionUsageReportId);
            if (!deliveredThisReceipt && !deliveredLegacy) {
                await settleCanonicalTranscription(recording.authSubject, receipt, db);
                await incrementTranscriptionUsed(recording.authSubject, receipt.consumedSeconds, receipt.id, db, receipt.acceptedAt);
            }
            const saved = await db.collection<Recording>(Collections.RECORDINGS).updateOne(fence, {
                $set: { 'transcriptionReceipt.queuedAt': new Date(),
                    ...(!deliveredLegacy ? { transcriptionUsageReportId: receipt.id, transcriptionUsageReportedAt: new Date() } : {}) },
                $unset: { transcriptionSettlementRepair: '' },
            });
            if (saved.matchedCount) count++;
        } catch (error) {
            // Preserve the unresolved receipt and its funds. Backoff plus oldest-
            // check ordering lets other canonical receipts repair independently.
            await db.collection<Recording>(Collections.RECORDINGS).updateOne(fence, { $set: { transcriptionSettlementRepair: {
                checkedAt: new Date(), retryAt: new Date(Date.now() + 5 * 60_000),
                error: (error instanceof Error ? error.message : 'Audio settlement requires reconciliation.').slice(0, 300),
            } } });
        }
    }
    return count;
}
