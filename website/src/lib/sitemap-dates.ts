import { readFile } from 'node:fs/promises';

/** Use the guide's published editorial dates, never its build or source-review time. */
export async function guideLastmod(page: string, outputDirectory: URL): Promise<string | undefined> {
    const pathname = new URL(page).pathname.replace(/\/$/, '');
    if (!pathname.startsWith('/guides/')) return undefined;

    // Read the already-rendered Article so the sitemap and page share one validated source.
    const html = await readFile(new URL(`.${pathname}.html`, outputDirectory), 'utf8');
    for (const [, json] of html.matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
        const schema = JSON.parse(json);
        const article = (schema['@graph'] ?? [schema]).find((node: Record<string, unknown>) =>
            node['@type'] === 'Article' && node.mainEntityOfPage === page);
        if (!article) continue;

        const value = article.dateModified ?? article.datePublished;
        if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
            throw new Error(`Published guide has no valid editorial date: ${pathname}`);
        }
        return new Date(value).toISOString();
    }
    throw new Error(`Published guide has no matching Article metadata: ${pathname}`);
}
