import { embeddingProfile } from '@/lib/search/profile';
import { passageVectorIndexDefinition } from '@/lib/search/readiness';
import { PASSAGES_COLLECTION, PASSAGE_VECTOR_INDEX } from '@/lib/search/passages';
import { logger } from '@/lib/logger';
const ATLAS_SEARCH_INDEX_CONFIG = {
    mappings: {
        dynamic: false,
        fields: {
            authSubject: {
                type: 'string',
            },
            summary: {
                type: 'string',
            },
            contactName: {
                type: 'string',
            },
            fileName: {
                type: 'string',
            },
            fullTranscript: {
                type: 'document',
                fields: {
                    text: {
                        type: 'string',
                    },
                },
            },
            tags: {
                type: 'string',
            },
            standardizedDisplayName: {
                type: 'string',
            },
        },
    },
};

export function printAtlasIndexInstructions() {
    logger.info('');
    logger.info('Optional search indexes require separate setup. Ordinary keyword search works without them. See docs/setup-guide.md#search-setup.');
    logger.info('');
    logger.info('1. Atlas Search index for full-text API search');
    logger.info('   - Index name: recordings_text_search');
    logger.info('   - Collection: recordings');
    logger.info('   - JSON Configuration:');
    logger.info(JSON.stringify(ATLAS_SEARCH_INDEX_CONFIG, null, 2));
    logger.info('');
    logger.info('2. MongoDB Vector Search index for semantic search');
    logger.info(`   - Index name: ${PASSAGE_VECTOR_INDEX}`);
    logger.info(`   - Collection: ${PASSAGES_COLLECTION}`);
    logger.info('   - JSON Configuration:');
    try { logger.info(JSON.stringify(passageVectorIndexDefinition(embeddingProfile().dimensions), null, 2)); }
    catch { logger.warn('Configure the embedding model and SEARCH_EMBEDDING_DIMENSIONS before creating the semantic index.'); }
}
