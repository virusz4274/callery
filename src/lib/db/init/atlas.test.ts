import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { logger } from '@/lib/logger';
import { printAtlasIndexInstructions } from './atlas';

test('the copyable search indexes in the setup guide match db:init for the 3072-dimensional example', async t => {
    const guide = await readFile(new URL('../../../../docs/setup-guide.md', import.meta.url), 'utf8');
    const previous = process.env.SEARCH_EMBEDDING_DIMENSIONS;
    t.after(() => {
        if (previous === undefined) delete process.env.SEARCH_EMBEDDING_DIMENSIONS;
        else process.env.SEARCH_EMBEDDING_DIMENSIONS = previous;
    });
    process.env.SEARCH_EMBEDDING_DIMENSIONS = '3072';
    const lines: string[] = [];
    t.mock.method(logger, 'info', (message: string) => lines.push(message));
    printAtlasIndexInstructions();

    for (const name of ['recording_passages_vector_search', 'recordings_text_search']) {
        const section = guide.split(/^### /m).find(part => part.includes(name));
        const example = section?.split('```json')[1]?.split('```')[0];
        assert.ok(example, `Missing setup example for ${name}`);
        const index = lines.findIndex(line => line.includes(name));
        assert.ok(index >= 0, `Missing CLI instructions for ${name}`);
        const definition = lines.slice(index).find(line => line.startsWith('{'));
        assert.ok(definition);
        assert.deepEqual(JSON.parse(example), JSON.parse(definition));
    }
});
