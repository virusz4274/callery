/** Files are ordered by upload time, newest first. Always protect explicit choices before filling spare space. */
export function protectedRecordingIds(files: readonly { id: string; bytes: number }[], capacityBytes: number, pinned: readonly string[]) {
    const keep = new Set(pinned);
    const invalid = () => new Error('Check the selected files and storage limit.');
    if (keep.size !== pinned.length || keep.size > 1000 || !Number.isSafeInteger(capacityBytes) || capacityBytes < 0) throw invalid();
    let available = capacityBytes;
    const seen = new Set<string>();
    for (const file of files) {
        if (seen.has(file.id) || !Number.isSafeInteger(file.bytes) || file.bytes <= 0) throw invalid();
        seen.add(file.id);
        if (keep.has(file.id)) available -= file.bytes;
    }
    if (available < 0 || pinned.some(id => !seen.has(id))) throw invalid();
    for (const { id, bytes } of files) {
        if (keep.has(id) || bytes > available) continue;
        keep.add(id);
        available -= bytes;
    }
    return keep;
}
