import { randomUUID } from 'node:crypto';
import { MongoServerError, type Db } from 'mongodb';
import { migrationEvidenceKey } from './migration-baseline';
import { readStripeMigrationBaseline } from './stripe-migration-reader';

type SourceSnapshot = Exclude<Awaited<ReturnType<typeof readStripeMigrationBaseline>>, { unavailable: string }>;

interface ReviewedCheckpoint {
    id: string;
    reviewedAt: Date;
    proposedCutoverAt: Date;
    sourceCheckpointId: string;
    source: SourceSnapshot;
    readinessBlockers: string[];
}

interface MigrationStage {
    _id: string;
    version: 1;
    sourceProvider: 'stripe';
    destinationProvider: 'dodo';
    revision: number;
    state: 'unreviewed' | 'prepared_blocked';
    createdAt: Date;
    lease?: { token: string; until: Date };
    currentCheckpointId?: string;
}

interface MigrationReview { _id: string; accountKey: string; checkpoint: ReviewedCheckpoint }
const STAGES = 'billing_migration_staging';
const REVIEWS = 'billing_migration_reviews';
const LEASE_MS = 120_000;

const reviewStorageKey = (account: string, id: string) => migrationEvidenceKey('migration-review', JSON.stringify([account, id]));

export async function readReviewedStripeMigration(db: Db, subject: string, id: string): Promise<ReviewedCheckpoint> {
    const accountKey = migrationEvidenceKey('account', subject);
    const stage = await db.collection<MigrationStage>(STAGES).findOne({ _id: accountKey, version: 1, currentCheckpointId: id });
    const review = stage && await db.collection<MigrationReview>(REVIEWS).findOne({ _id: reviewStorageKey(accountKey, id), accountKey });
    if (!review || review.checkpoint.id !== id || review.checkpoint.source.accountKey !== accountKey) throw new Error('Select the current reviewed migration checkpoint.');
    return review.checkpoint;
}
export const MIGRATION_APPLY_DISABLED = 'Use --authorize and verified Dodo checkout for eligible recurring subscriptions, or --apply-lifetime for an eligible existing Lifetime purchase.';

export interface MigrationPreparation {
    subject: string;
    expectedCheckpointId: string;
    proposedCutoverAt: Date;
}

function verifyReviewedSource(source: Awaited<ReturnType<typeof readStripeMigrationBaseline>>, expected: string): SourceSnapshot {
    if ('unavailable' in source) throw new Error('The selected account is unavailable.');
    if (source.checkpointId !== expected || source.blockers.includes('source_changed_during_read')) {
        throw new Error('The source changed. Review a fresh dry-run checkpoint before preparing this account.');
    }
    return source;
}

function readinessBlockers(source: SourceSnapshot, boundary: Date) {
    const reasons = new Set(source.blockers);
    // A reviewed database record carries no authority to retire remote grants,
    // cancel live renewals, or change the owner of already accepted work.
    reasons.add('source_final_settlement_not_independently_verified');
    reasons.add('destination_entitlement_handoff_not_approved');
    if (source.paidCoverage && boundary < new Date(source.paidCoverage.end)) reasons.add('proposed_cutover_precedes_paid_coverage_end');
    return [...reasons].sort();
}

/** Persist a reviewed inventory only. Runtime payment and entitlement data is untouched. */
export async function prepareStripeMigration(db: Db, input: MigrationPreparation) {
    const { subject, expectedCheckpointId, proposedCutoverAt } = input;
    if (!/^[a-f0-9]{64}$/.test(expectedCheckpointId) || !Number.isFinite(proposedCutoverAt.valueOf())) throw new Error('A reviewed checkpoint hash and a valid cutover date are required.');
    const baseline = verifyReviewedSource(await readStripeMigrationBaseline(db, subject), expectedCheckpointId);
    const stages = db.collection<MigrationStage>(STAGES);
    const account = baseline.accountKey, token = randomUUID(), now = new Date();
    try {
        await stages.updateOne({ _id: account }, { $setOnInsert: { version: 1, sourceProvider: 'stripe', destinationProvider: 'dodo',
            revision: 0, state: 'unreviewed', createdAt: now } }, { upsert: true });
    } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
    }
    const leased = await stages.findOneAndUpdate({ _id: account, version: 1, $or: [{ lease: { $exists: false } }, { 'lease.until': { $lte: now } }] }, {
        $set: { lease: { token, until: new Date(now.getTime() + LEASE_MS) } },
    }, { returnDocument: 'after' });
    if (!leased) throw new Error('Another migration review is updating this account. Retry after its lease ends.');
    try {
        const source = verifyReviewedSource(await readStripeMigrationBaseline(db, subject), expectedCheckpointId);
        const id = migrationEvidenceKey('reviewed-migration-checkpoint-v1', JSON.stringify([expectedCheckpointId, proposedCutoverAt.toISOString()]));
        const reviews = db.collection<MigrationReview>(REVIEWS);
        const checkpoint: ReviewedCheckpoint = { id, reviewedAt: new Date(), proposedCutoverAt, sourceCheckpointId: expectedCheckpointId,
            source: JSON.parse(JSON.stringify(source)) as SourceSnapshot, readinessBlockers: readinessBlockers(source, proposedCutoverAt) };
        const reviewKey = reviewStorageKey(account, id);
        await reviews.updateOne({ _id: reviewKey }, { $setOnInsert: { accountKey: account, checkpoint } }, { upsert: true });
        const saved = await reviews.findOne({ _id: reviewKey, accountKey: account });
        if (!saved) throw new Error('The reviewed migration snapshot needs reconciliation.');
        if (leased.currentCheckpointId !== id) {
            const result = await stages.updateOne({ _id: account, revision: leased.revision, 'lease.token': token, 'lease.until': { $gt: new Date() } }, {
                $set: { currentCheckpointId: id, state: 'prepared_blocked' }, $inc: { revision: 1 },
            });
            if (!result.matchedCount) throw new Error('The migration review lease changed. Retry the exact reviewed checkpoint.');
        }
        return { accountKey: account, migrationAllowed: false, ...saved.checkpoint };
    } finally {
        await stages.updateOne({ _id: account, 'lease.token': token }, { $unset: { lease: '' } });
    }
}
