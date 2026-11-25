import * as zlib from 'node:zlib';
import { ExportProcessingError } from './errors';

const ZIP64_VERSION = 45;
const STORE_WITH_DESCRIPTOR = 0x0808;
const ZIP64_UINT32 = 0xffffffff;
const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = (value & 1 ? 0xedb88320 : 0) ^ (value >>> 1);
    return value >>> 0;
});

function checksum(bytes: Uint8Array, previous: number): number {
    if (typeof zlib.crc32 === 'function') return zlib.crc32(bytes, previous);
    let value = previous ^ ZIP64_UINT32;
    for (const byte of bytes) value = crcTable[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ ZIP64_UINT32) >>> 0;
}

function header(length: number, signature: number) {
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    const u16 = (offset: number, value: number) => view.setUint16(offset, value, true);
    const u32 = (offset: number, value: number) => view.setUint32(offset, value, true);
    const u64 = (offset: number, value: number) => view.setBigUint64(offset, BigInt(value), true);
    u32(0, signature);
    return { bytes, u16, u32, u64 };
}

export interface ArchiveEntry {
    name: string;
    size: number;
    contents: Uint8Array | AsyncIterable<Uint8Array>;
}

/** Write STORE entries with ZIP64 data descriptors, central directory and locator.
 * Only entry names and checksums survive a source stream, so sizes can exceed 4 GiB.
 */
export async function* streamZip64(entries: AsyncIterable<ArchiveEntry>): AsyncGenerator<Uint8Array> {
    const centralEntries: { name: Uint8Array; offset: number; size: number; crc: number }[] = [];
    let cursor = 0;
    for await (const entry of entries) {
        const name = new TextEncoder().encode(entry.name);
        if (!name.length || name.length > 0xffff || !Number.isSafeInteger(entry.size) || entry.size < 0) {
            throw new ExportProcessingError('archive-build', 'archive');
        }
        const local = header(30, 0x04034b50);
        local.u16(4, ZIP64_VERSION);
        local.u16(6, STORE_WITH_DESCRIPTOR);
        local.u16(12, 33); // DOS date 1980-01-01, earlier than any recording.
        local.u32(18, ZIP64_UINT32);
        local.u32(22, ZIP64_UINT32);
        local.u16(26, name.length);
        local.u16(28, 20);
        const localZip64 = header(20, 0x00100001);
        localZip64.u64(4, entry.size);
        localZip64.u64(12, entry.size);

        const offset = cursor;
        yield local.bytes;
        yield name;
        yield localZip64.bytes;
        let bytesRead = 0;
        let crc = 0;
        const contents = entry.contents instanceof Uint8Array ? [entry.contents] : entry.contents;
        for await (const chunk of contents) {
            bytesRead += chunk.byteLength;
            if (bytesRead > entry.size) throw new ExportProcessingError('source-download', 'source-size');
            crc = checksum(chunk, crc);
            yield chunk;
        }
        if (bytesRead !== entry.size) throw new ExportProcessingError('source-download', 'source-size');
        const descriptor = header(24, 0x08074b50);
        descriptor.u32(4, crc);
        descriptor.u64(8, entry.size);
        descriptor.u64(16, entry.size);
        yield descriptor.bytes;

        centralEntries.push({ name, offset, size: entry.size, crc });
        cursor += local.bytes.length + name.length + localZip64.bytes.length + entry.size + descriptor.bytes.length;
    }

    const centralOffset = cursor;
    for (const entry of centralEntries) {
        const central = header(46, 0x02014b50);
        central.u16(4, 0x032d); // ZIP64 version 4.5, created on Unix.
        central.u16(6, ZIP64_VERSION);
        central.u16(8, STORE_WITH_DESCRIPTOR);
        central.u16(14, 33);
        central.u32(16, entry.crc);
        central.u32(20, ZIP64_UINT32);
        central.u32(24, ZIP64_UINT32);
        central.u16(28, entry.name.length);
        central.u16(30, 28);
        central.u32(38, 0x81a40000); // Regular file, mode 0644.
        central.u32(42, ZIP64_UINT32);
        const centralZip64 = header(28, 0x00180001);
        centralZip64.u64(4, entry.size);
        centralZip64.u64(12, entry.size);
        centralZip64.u64(20, entry.offset);
        yield central.bytes;
        yield entry.name;
        yield centralZip64.bytes;
        cursor += central.bytes.length + entry.name.length + centralZip64.bytes.length;
    }

    const zip64End = header(56, 0x06064b50);
    zip64End.u64(4, 44);
    zip64End.u16(12, ZIP64_VERSION);
    zip64End.u16(14, ZIP64_VERSION);
    zip64End.u64(24, centralEntries.length);
    zip64End.u64(32, centralEntries.length);
    zip64End.u64(40, cursor - centralOffset);
    zip64End.u64(48, centralOffset);
    yield zip64End.bytes;
    const locator = header(20, 0x07064b50);
    locator.u64(8, cursor);
    locator.u32(16, 1);
    yield locator.bytes;
    const end = header(22, 0x06054b50);
    end.u16(8, 0xffff);
    end.u16(10, 0xffff);
    end.u32(12, ZIP64_UINT32);
    end.u32(16, ZIP64_UINT32);
    yield end.bytes;
}
