import type { APIRoute } from 'astro';
import { readFile } from 'node:fs/promises';
import { documentationPages } from '../../lib/documentation';
import { resolveDocumentationLink } from '../../lib/documentation-links';
import { siteUrl } from '../../lib/site';

export function getStaticPaths() {
    return documentationPages.map(({ slug }) => ({ params: { slug } }));
}

export const GET: APIRoute = async ({ params }) => {
    // Only the same published documents as the HTML site. Never read a request path.
    const page = documentationPages.find(entry => entry.slug === params.slug);
    if (!page) return new Response(null, { status: 404 });
    const source = `docs/${page.slug}.md`;
    const raw = await readFile(`../${source}`, 'utf8');
    // Preserve literal examples. Make inline links portable outside the website.
    let code = false;
    const markdown = raw.split('\n').map(line => {
        if (/^\s*(?:```|~~~)/.test(line)) code = !code;
        if (code) return line;
        return line.replace(/\]\(([^\s)]+)\)/g, (match, href: string) => {
            if (href.startsWith('#')) return match;
            const link = resolveDocumentationLink(href, source);
            return `](${link.startsWith('/') ? siteUrl(link) : link})`;
        });
    }).join('\n');
    return new Response(markdown, { headers: { 'Content-Type': 'text/markdown; charset=utf-8' } });
};
