import { extractUploadExtension, getPreferredUploadMimeType } from '../../../src/lib/upload-audio-support';
import { parseRecordingFilename } from '../../../src/lib/utils/filename-parser';

const dateFormat = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
});

interface FilenameCheck {
    message: string;
    details?: { caller: string; date: string };
}

/** Preview what an original filename contributes. Audio and device access are outside this check. */
export function checkFilename(filename: string): FilenameCheck {
    const parsed = parseRecordingFilename(filename);
    if (parsed.issues.includes('invalid-filename')) {
        return { message: 'Paste just the filename, including its extension. Leave out the folder path.' };
    }
    const extension = extractUploadExtension(filename);
    if (!extension) return { message: 'Include the file extension, such as .m4a.' };
    if (!getPreferredUploadMimeType(filename)) {
        return { message: 'Unsupported extension. Look for an original MP3, WAV, M4A, MP4 or WebM file. Renaming it won’t convert the audio.' };
    }

    // Match parseUploadContactFromFilename. Invalid metadata is discarded as a whole.
    const valid = parsed.status === 'recognized';
    const caller = valid ? [parsed.name, parsed.phoneNumber].filter(Boolean).join(' · ') : '';
    // Use the calendar day as written, even if a BCR offset puts the instant on another UTC day.
    const date = valid && parsed.calendarDate ? dateFormat.format(new Date(parsed.calendarDate)) : '';
    const details = { caller: caller || 'Unknown caller', date: date || 'Upload time' };
    const format = extension === 'webm' ? 'WebM' : extension.toUpperCase();
    let message = `${format} is supported. This name has no usable call details. Check the original filename.`;
    if (caller && date) message = `${format} is supported. Callery can read the caller and date.`;
    else if (date) message = `${format} is supported. Only the call date is clear from this name.`;
    else if (parsed.timestampMeaning === 'recording-end') {
        message = 'This timestamp marks the end of the recording. Callery can’t use it as the call date.';
    } else if (parsed.issues.includes('invalid-date')) {
        message = 'The date or time is invalid. Check the digits in the original filename.';
    }
    return { message, details };
}
