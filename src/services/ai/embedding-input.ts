import type { EmbeddingProfile } from '@/lib/search/types';
import type { IAIService } from './types';

type EmbeddingModel = Pick<EmbeddingProfile, 'provider' | 'model'>;

export function usesGeminiEmbedding2({ provider, model }: EmbeddingModel): boolean {
    return provider === 'gemini' && (model === 'gemini-embedding-2' || model === 'models/gemini-embedding-2');
}

export function embeddingPrompt(model: EmbeddingModel, purpose: 'document' | 'query', text: string): string {
    if (!usesGeminiEmbedding2(model)) return text;
    const instruction = purpose === 'query' ? 'task: search result | query: ' : 'title: none | text: ';
    return instruction + text;
}

/** Measure the complete prompt, including any model-specific retrieval instruction. */
export async function countEmbeddingPrompt(profile: EmbeddingProfile, service: IAIService, prompt: string): Promise<number> {
    return profile.countBasis === 'provider_tokenizer' && service.countInputTokens
        ? service.countInputTokens(profile.model, prompt)
        : Buffer.byteLength(prompt, 'utf8');
}
