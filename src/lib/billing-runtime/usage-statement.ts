import 'server-only';
import { createHmac } from 'node:crypto';
import { EncryptJWT, jwtDecrypt } from 'jose';
import type { Db, Document } from 'mongodb';
import type { User } from '@/lib/db/types';
import { featureSigningKey } from '@/lib/signing-key';
import type { LocalAudioReservation, LocalUsagePeriod } from '@/lib/billing/local-usage';
import type { UsageStatementDetail, UsageStatementEntry, UsageStatementResponse } from '@/lib/billing/public-types';
import { ledgerKey, type UsageSettlement } from './account-ledger';

const cursorAudience = 'callery:billing:usage-statement:v1';
const entryKinds = ['transcription', 'transcription_released', 'storage'] as const;
const digest = /^[0-9a-f]{64}$/;
type EntryKind = (typeof entryKinds)[number];
type Position = { timestamp: number; kind: EntryKind; key: string };
type StatementRow = Position & { entry: UsageStatementEntry };
type ArchiveRow<T> = { _id: string; data: T };

export class InvalidUsageStatementCursor extends Error {
    constructor() { super('Reopen the usage statement from the most recent page.'); }
}

function cursorKey() {
    return createHmac('sha256', featureSigningKey('APP_SIGNING_SECRET', 'usage-statement-cursor'))
        .update(cursorAudience).digest();
}

async function readCursor(cursor: string, subject: string) {
    try {
        if (cursor.length > 900) throw new InvalidUsageStatementCursor();
        const { payload } = await jwtDecrypt(cursor, cursorKey(), {
            audience: cursorAudience, subject: ledgerKey(subject), keyManagementAlgorithms: ['dir'],
            contentEncryptionAlgorithms: ['A256GCM'], requiredClaims: ['exp'],
        });
        const { timestamp, kind, key } = payload;
        if (typeof timestamp !== 'number' || !Number.isFinite(new Date(timestamp).getTime())
            || !entryKinds.includes(kind as EntryKind) || typeof key !== 'string' || !digest.test(key)) {
            throw new InvalidUsageStatementCursor();
        }
        return { timestamp, kind: kind as EntryKind, key };
    } catch {
        throw new InvalidUsageStatementCursor();
    }
}

function writeCursor({ timestamp, kind, key }: Position, subject: string) {
    return new EncryptJWT({ timestamp, kind, key }).setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
        .setSubject(ledgerKey(subject)).setAudience(cursorAudience).setExpirationTime('2h').encrypt(cursorKey());
}

function compare(left: Position, right: Position) {
    return right.timestamp - left.timestamp || entryKinds.indexOf(left.kind) - entryKinds.indexOf(right.kind)
        || (left.key < right.key ? 1 : left.key > right.key ? -1 : 0);
}

function archiveRange(field: string, kind: EntryKind, after?: Position, keyField = '_id'): Document {
    if (!after) return {};
    const timestamp = new Date(after.timestamp);
    if (after.kind === kind) return { $or: [
        { [field]: { $lt: timestamp } },
        { [field]: timestamp, [keyField]: { $lt: after.key } },
    ] };
    return { [field]: entryKinds.indexOf(kind) > entryKinds.indexOf(after.kind) ? { $lte: timestamp } : { $lt: timestamp } };
}

function positiveAmount(amount: number | undefined): amount is number {
    return amount !== undefined && Number.isSafeInteger(amount) && amount > 0;
}

function statementRow(subject: string, key: string, date: Date, detail: UsageStatementDetail): StatementRow | undefined {
    if (!(date instanceof Date) || !Number.isFinite(date.getTime()) || !positiveAmount(detail.amountMicros)) return;
    return {
        timestamp: date.getTime(), kind: detail.kind, key,
        entry: { ...detail, id: ledgerKey(JSON.stringify([subject, detail.kind, key])), date: date.toISOString() },
    };
}

function transcription(subject: string, key: string, receipt: UsageSettlement) {
    if (!receipt.localContractId) return;
    return statementRow(subject, key, receipt.acceptedAt, {
        kind: 'transcription', amountMicros: receipt.chargedMicros, weightedSeconds: receipt.consumedSeconds,
        includedSeconds: receipt.includedSeconds,
    });
}

function releasedTranscription(subject: string, key: string, hold: LocalAudioReservation) {
    if (hold.state !== 'released') return;
    return statementRow(subject, key, hold.acceptedAt, {
        kind: 'transcription_released', amountMicros: hold.heldMicros, weightedSeconds: hold.consumedSeconds,
    });
}

function storage(subject: string, key: string, period: LocalUsagePeriod) {
    if (!period.storage || !(period.end instanceof Date) || !Number.isFinite(period.end.getTime())) return;
    return statementRow(subject, key, period.start, {
        kind: 'storage', amountMicros: period.storage.grossEarnedMicros, periodEnd: period.end.toISOString(),
    });
}

async function archivedRows(db: Db, authSubject: string, count: number, after?: Position) {
    const [transcripts, releases, periods] = await Promise.all([
        db.collection<UsageSettlement & { _id: string }>('billing_usage_receipts').find({
            authSubject, localContractId: { $type: 'string' }, chargedMicros: { $gt: 0 },
            ...archiveRange('acceptedAt', 'transcription', after),
        }).sort({ acceptedAt: -1, _id: -1 }).limit(count).toArray(),
        db.collection<ArchiveRow<LocalAudioReservation>>('billing_financial_archive').find({
            authSubject, kind: 'local-audio', 'data.state': 'released', 'data.heldMicros': { $gt: 0 },
            ...archiveRange('data.acceptedAt', 'transcription_released', after),
        }).sort({ 'data.acceptedAt': -1, _id: -1 }).limit(count).toArray(),
        db.collection<ArchiveRow<LocalUsagePeriod>>('billing_financial_archive').find({
            authSubject, kind: 'local-period', 'data.storage.grossEarnedMicros': { $gt: 0 },
            ...archiveRange('data.start', 'storage', after),
        }).sort({ 'data.start': -1, _id: -1 }).limit(count).toArray(),
    ]);
    return [
        ...transcripts.map(row => transcription(authSubject, row._id, row)),
        ...releases.map(row => releasedTranscription(authSubject, row._id, row.data)),
        ...periods.map(row => storage(authSubject, row._id, row.data)),
    ];
}

/** Read the authenticated user's hot snapshot before querying archives written during ledger compaction. */
export async function readUsageStatement(
    db: Db, user: Pick<User, 'authSubject' | 'billingAccount'>, cursor?: string, limit = 12,
): Promise<UsageStatementResponse> {
    const { authSubject, billingAccount: account } = user;
    const after = cursor === undefined ? undefined : await readCursor(cursor, authSubject);
    const pageSize = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 50) : 12;
    const local = account?.localUsage;
    const { outstandingMicros = 0, reservedMicros = 0 } = account?.postpaidUsage ?? {};
    const rows = [
        ...await archivedRows(db, authSubject, pageSize + 1, after),
        ...Object.entries(account?.receipts ?? {}).map(([key, value]) => transcription(authSubject, key, value)),
        ...Object.entries(local?.audio ?? {}).map(([key, value]) => value.delivery
            ? transcription(authSubject, key, value.delivery)
            : releasedTranscription(authSubject, ledgerKey(`${authSubject}:local-audio:${value.id}`), value)),
        ...Object.entries(local?.periods ?? {}).map(([key, value]) =>
            storage(authSubject, ledgerKey(`${authSubject}:local-period:${key}`), value)),
    ];
    // Hot rows take precedence during compaction and share their canonical archive identity.
    const unique = new Map<string, StatementRow>();
    for (const row of rows) {
        if (row && (!after || compare(row, after) > 0)) unique.set(row.entry.id, row);
    }
    const ordered = [...unique.values()].sort(compare);
    const page = ordered.slice(0, pageSize);
    return {
        currency: 'USD', outstandingMicros, reservedMicros, entries: page.map(row => row.entry),
        ...(ordered.length > pageSize ? { nextCursor: await writeCursor(page[page.length - 1], authSubject) } : {}),
    };
}
