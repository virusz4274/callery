import type { FileSystemNode } from '@/lib/types';
import type { Recording } from '@/lib/db/types';
import { normalizeContactName, normalizeContactPhoneNumber } from '@/lib/db/contacts/normalize';
import { getRecordingCallerLabel } from '@/lib/recording-label';

/**
 * Converts a file size in bytes to a human-readable string.
 */
function formatFileSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

type FileIdentity = Pick<Recording, 'contactId' | 'contactName' | 'contactMatchSource' | 'phoneNumber'>;
export type FileTreeRecording = FileIdentity & Pick<Recording, '_id' | 'authSubject' | 'recordedAt' | 'fileSize'>;

export function getFileFolderKey(recording: FileIdentity): string {
    if (recording.contactId) return `contact-${recording.contactId}`;
    if (recording.contactMatchSource !== 'name' && recording.phoneNumber && recording.phoneNumber !== 'Unknown') {
        return `phone-${normalizeContactPhoneNumber(recording.phoneNumber)}`;
    }
    return `name-${normalizeContactName(getRecordingCallerLabel(recording))}`;
}

export function recordingFileNode(recording: Pick<FileTreeRecording, '_id' | 'recordedAt' | 'fileSize'>, name: string): FileSystemNode {
    return { id: `file-${recording._id}`, name, type: 'file', recordingId: recording._id.toString(),
        size: formatFileSize(recording.fileSize), lastModified: recording.recordedAt.toISOString() };
}
