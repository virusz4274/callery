import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const wordmarkData = await readFile(join(process.cwd(), 'public/brand/callery-wordmark.png'), 'base64');

// Embed the local asset so social previews render without an external image fetch.
export const brandWordmarkSrc = `data:image/png;base64,${wordmarkData}`;
