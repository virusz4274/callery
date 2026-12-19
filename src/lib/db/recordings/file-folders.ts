import { ObjectId, type Filter, type Db } from 'mongodb';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { getFileFolderKey, recordingFileNode, type FileTreeRecording } from '@/lib/file-system-tree';
import { getRecordingCallerLabel } from '@/lib/recording-label';
import type { FileSystemFolderPage, FileSystemNode } from '@/lib/types';
import { hydrateRecordingContacts } from './hydrate-contacts';

export const FILE_TREE_PROJECTION = { _id: 1, authSubject: 1, contactId: 1, contactName: 1, contactMatchSource: 1,
    phoneNumber: 1, recordedAt: 1, fileSize: 1 } as const;

export function isFileFolderPath(path: string[]): boolean {
    const [group, year, month] = path;
    return path.length <= 3 && (group === undefined || /^contact-[a-f\d]{24}$/i.test(group) || /^phone-\+?\d*$/u.test(group) ||
        group.startsWith('name-') && group.length <= 1024) &&
        (year === undefined || /^[1-9]\d{3}$/u.test(year)) && (month === undefined || /^(0[1-9]|1[0-2])$/u.test(month));
}

type Cursor = Pick<FileSystemNode, 'id' | 'name' | 'lastModified'> & { path: string[] };

export function readFileFolderCursor(token: string, path: string[]): Cursor | null {
    if (token.length > 4096 || !/^[\w-]+$/u.test(token)) return null;
    try {
        const cursor: Cursor = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
        return Array.isArray(cursor.path) && JSON.stringify(cursor.path) === JSON.stringify(path) && typeof cursor.id === 'string' &&
            typeof cursor.name === 'string' && typeof cursor.lastModified === 'string' && Number.isFinite(Date.parse(cursor.lastModified)) &&
            (path.length !== 3 || /^file-[a-f\d]{24}$/i.test(cursor.id)) ? cursor : null;
    } catch { return null; }
}

const folderNode = (id: string, name: string, recordedAt: Date): FileSystemNode => ({ id, name, type: 'folder', lastModified: recordedAt.toISOString() });
const compareFolders = (a: Pick<FileSystemNode, 'id' | 'name'>, b: Pick<FileSystemNode, 'id' | 'name'>) =>
    a.name.localeCompare(b.name, 'en') || (a.id < b.id ? -1 : Number(a.id > b.id));

function pageOf(nodes: FileSystemNode[], path: string[], limit: number) {
    const items = nodes.slice(0, limit);
    const last = items.at(-1);
    const nextCursor = last && nodes.length > limit
        ? Buffer.from(JSON.stringify({ id: last.id, name: last.name, lastModified: last.lastModified, path })).toString('base64url') : null;
    return { items, nextCursor };
}

export async function listFileFolder(owner: string, path: string[], cursor: Cursor | null, limit: number, database?: Db): Promise<FileSystemFolderPage> {
    const db = database ?? await getMongoDb();
    const collection = db.collection<FileTreeRecording>(Collections.RECORDINGS);
    const active = { authSubject: owner, isArchived: { $ne: true } };
    const folders = [{ id: 'root', name: 'Home' }];
    const [group, year, month] = path;

    if (!group) {
        // Collapse repeated caller identities in Mongo, then normalize the remaining identities.
        const rows = await collection.aggregate<FileTreeRecording>([
            { $match: active }, { $sort: { recordedAt: -1, _id: -1 } }, { $project: FILE_TREE_PROJECTION },
            { $group: { _id: { contactId: '$contactId', raw: { $cond: [{ $ifNull: ['$contactId', false] }, null,
                { contactName: '$contactName', phoneNumber: '$phoneNumber', contactMatchSource: '$contactMatchSource' }] } },
                recording: { $first: '$$ROOT' } } },
            { $replaceRoot: { newRoot: '$recording' } },
        ]).toArray();
        const identities = new Map<string, FileTreeRecording>();
        for (const row of rows) {
            const key = getFileFolderKey(row);
            const previous = identities.get(key);
            if (!previous || +previous.recordedAt < +row.recordedAt || +previous.recordedAt === +row.recordedAt && previous._id.toString() < row._id.toString()) {
                identities.set(key, row);
            }
        }
        const hydrated = await hydrateRecordingContacts(owner, [...identities.values()], db);
        const nodes = hydrated.map(row => folderNode(getFileFolderKey(row), getRecordingCallerLabel(row), row.recordedAt)).sort(compareFolders);
        return { folders, folderExists: true, ...pageOf(cursor ? nodes.filter(node => compareFolders(node, cursor) > 0) : nodes, path, limit) };
    }

    const groupFilter = group.startsWith('contact-') ? { contactId: new ObjectId(group.slice(8)) } : { contactId: null };
    const period = year ? { $gte: new Date(Number(year), Number(month ?? '01') - 1, 1),
        $lt: month ? new Date(Number(year), Number(month), 1) : new Date(Number(year) + 1, 0, 1) } : null;
    const after = cursor && month ? new Date(cursor.lastModified) : null;
    const filter: Filter<FileTreeRecording> = { ...active, ...groupFilter, ...(period ? { recordedAt: period } : {}),
        ...(after && cursor ? { $or: [{ recordedAt: { $lt: after } }, { recordedAt: after, _id: { $lt: new ObjectId(cursor.id.slice(5)) } }] } : {}) };
    const nodes: FileSystemNode[] = [];
    const distinct = new Set<string>();
    let label: string | undefined;
    // A page cursor changes the first row. For unlinked callers, use the
    // newest call in the group for the breadcrumb, and each call's own name below.
    if (!group.startsWith('contact-') && (year || after)) {
        for await (const candidate of collection.find({ ...active, contactId: null }, { projection: FILE_TREE_PROJECTION }).sort({ recordedAt: -1, _id: -1 })) {
            if (getFileFolderKey(candidate) !== group) continue;
            label = getRecordingCallerLabel(candidate);
            break;
        }
    }
    let found = false;
    for await (const row of collection.find(filter, { projection: FILE_TREE_PROJECTION }).sort({ recordedAt: -1, _id: -1 })) {
        if (getFileFolderKey(row) !== group) continue;
        found = true;
        if (label === undefined) {
            const [named] = await hydrateRecordingContacts(owner, [row], db);
            label = getRecordingCallerLabel(named);
        }
        if (month) {
            nodes.push(recordingFileNode(row, row.contactId ? label : getRecordingCallerLabel(row)));
            if (nodes.length > limit) break;
        } else {
            const id = year ? String(row.recordedAt.getMonth() + 1).padStart(2, '0') : String(row.recordedAt.getFullYear());
            if (distinct.has(id)) continue;
            distinct.add(id);
            nodes.push(folderNode(id, id, row.recordedAt));
        }
    }

    if (label !== undefined) {
        folders.push({ id: group, name: label });
        if (year) folders.push({ id: year, name: year });
        if (month) folders.push({ id: month, name: month });
    }
    if (!month) nodes.sort(compareFolders);
    return { folders, folderExists: Boolean(found || after),
        ...pageOf(cursor && !month ? nodes.filter(node => compareFolders(node, cursor) > 0) : nodes, path, limit) };
}
