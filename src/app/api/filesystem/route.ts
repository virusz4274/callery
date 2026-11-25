import { NextRequest, NextResponse } from 'next/server';
import { getUserFromRequest } from '@/lib/auth-utils';
import { buildFileSystemTree, type FileTreeRecording } from '@/lib/file-system-tree';
import { FILE_TREE_PROJECTION, isFileFolderPath, listFileFolder, readFileFolderCursor } from '@/lib/db/recordings/file-folders';
import { hydrateRecordingContacts } from '@/lib/db/recordings/hydrate-contacts';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { logger } from '@/lib/logger';

/**
 * GET /api/filesystem
 * 
 * Returns a file system tree structure for the authenticated user's recordings.
 */
export async function GET(request: NextRequest) {
    const authSubject = await getUserFromRequest(request);

    if (!authSubject) {
        return NextResponse.json(
            { error: 'Unauthorized' },
            { status: 401 }
        );
    }

    try {
        const params = new URL(request.url).searchParams;
        const headers = { 'Cache-Control': 'private, no-store' };
        if (params.has('folder')) {
            const path = params.getAll('folder');
            if (path.length === 1 && path[0] === '') path.pop();
            const limit = Number(params.get('limit') ?? '50');
            const rawCursor = params.get('cursor');
            const cursor = rawCursor ? readFileFolderCursor(rawCursor, path) : null;
            if (!isFileFolderPath(path) || !Number.isInteger(limit) || limit < 1 || limit > 100 || (rawCursor !== null && !cursor)) {
                return NextResponse.json({ error: 'Invalid folder page' }, { status: 400, headers });
            }
            return NextResponse.json(await listFileFolder(authSubject, path, cursor, limit), { headers });
        }

        // Retain the original tree response for callers outside the browser.
        const db = await getMongoDb();
        const recordings = await db.collection<FileTreeRecording>(Collections.RECORDINGS)
            .find({ authSubject, isArchived: { $ne: true } }, { projection: FILE_TREE_PROJECTION }).sort({ recordedAt: -1, _id: -1 }).toArray();
        return NextResponse.json({ fileSystem: buildFileSystemTree(await hydrateRecordingContacts(authSubject, recordings, db)) }, { headers });
    } catch (error) {
        logger.error('Error building file system:', error);
        return NextResponse.json(
            { error: 'Failed to build file system' },
            { status: 500 }
        );
    }
}
