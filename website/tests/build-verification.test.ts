import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyBuild } from '../scripts/verify-build.mjs';

const origin = 'https://www.fixture-callery.com';
const date = '2026-11-12T00:00:00.000Z';
const paths = ['/', '/404', '/pricing', '/guides/test', ...Array.from({ length: 8 }, (_, index) => `/page-${index}`)];

async function publication(indexable: boolean, launchStage: 'coming-soon' | 'open') {
    const directory = await mkdtemp(path.join(tmpdir(), 'callery-verifier-'));
    await mkdir(path.join(directory, 'guides'));
    await writeFile(path.join(directory, 'social.png'), 'synthetic image fixture');
    const entries = [];
    for (const pathname of paths) {
        const url = `${origin}${pathname}`;
        const excluded = pathname === '/404' || (pathname === '/pricing' && launchStage === 'coming-soon');
        const title = `Synthetic ${pathname} | Callery`;
        const description = `Synthetic description for ${pathname}`;
        const nodes = [
            { '@type': 'Organization', name: 'Callery', url: `${origin}/` },
            { '@type': 'WebSite', name: 'Callery', url: `${origin}/` },
            ...(pathname.startsWith('/guides/') ? [{ '@type': 'Article', headline: 'Synthetic guide', mainEntityOfPage: url, datePublished: date }] : []),
        ];
        await writeFile(path.join(directory, pathname === '/' ? 'index.html' : `${pathname.slice(1)}.html`), `<!doctype html><html lang="en"><head>
<title>${title}</title><meta name="description" content="${description}"><link rel="canonical" href="${url}">
<meta name="robots" content="${indexable && !excluded ? 'index, follow' : 'noindex, nofollow'}">
<meta property="og:title" content="${title}"><meta name="twitter:title" content="${title}">
<meta property="og:description" content="${description}"><meta name="twitter:description" content="${description}">
<meta property="og:url" content="${url}"><meta property="og:image" content="${origin}/social.png">
<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': nodes })}</script>
</head><body><main><h1>Synthetic ${pathname}</h1><a href="/">Home</a></main></body></html>`);
        if (!excluded) entries.push(`<url><loc>${url}</loc>${pathname.startsWith('/guides/') ? `<lastmod>${date}</lastmod>` : ''}</url>`);
    }
    await writeFile(path.join(directory, 'robots.txt'), indexable ? `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap-index.xml\n` : 'User-agent: *\nDisallow: /\n');
    await writeFile(path.join(directory, '_headers'), indexable ? '/*\n  X-Frame-Options: DENY\n' : '/*\n  X-Robots-Tag: noindex, nofollow\n');
    await writeFile(path.join(directory, 'sitemap-index.xml'), `<sitemapindex><sitemap><loc>${origin}/sitemap-0.xml</loc></sitemap></sitemapindex>`);
    await writeFile(path.join(directory, 'sitemap-0.xml'), `<urlset>${entries.join('')}</urlset>`);
    return directory;
}

test('verifier accepts both launch stages and intentionally non-indexable previews', async () => {
    for (const launchStage of ['coming-soon', 'open'] as const) {
        for (const indexable of [true, false]) {
            const directory = await publication(indexable, launchStage);
            try { assert.equal((await verifyBuild(directory, { launchStage })).pages, 12); }
            finally { await rm(directory, { recursive: true, force: true }); }
        }
    }
});

const corruptions: Array<[string, string, (html: string) => string, RegExp]> = [
    ['wrong canonical', 'page-0.html', html => html.replace('rel="canonical" href="https://www.fixture-callery.com/page-0"', 'rel="canonical" href="https://www.fixture-callery.com/page-1"'), /canonical must match/],
    ['duplicate metadata', 'page-0.html', html => html.replaceAll('Synthetic /page-0 | Callery', 'Synthetic / | Callery'), /duplicate page title/],
    ['empty description', 'page-0.html', html => html.replace('name="description" content="Synthetic description for /page-0"', 'name="description" content=""'), /description must appear once and be nonempty/],
    ['multiple headings', 'page-0.html', html => html.replace('</h1>', '</h1><h1>Another heading</h1>'), /exactly one nonempty H1/],
    ['empty structured graph', 'page-0.html', html => html.replace(/<script type="application\/ld\+json">.*?<\/script>/, '<script type="application/ld+json">{"@context":"https://schema.org","@graph":[]}</script>'), /structured data graph is empty/],
    ['incorrect indexing', 'page-0.html', html => html.replace('content="index, follow"', 'content="noindex, nofollow"'), /robots metadata disagrees/],
    ['missing sitemap page', 'sitemap-0.xml', xml => xml.replace(/<url><loc>[^<]+\/page-0<\/loc><\/url>/, ''), /Sitemap must list every eligible page/],
    ['incorrect guide date', 'sitemap-0.xml', xml => xml.replace(date, '2026-11-13T00:00:00.000Z'), /sitemap date disagrees/],
    ['fabricated static page date', 'sitemap-0.xml', xml => xml.replace(`<loc>${origin}/</loc>`, `<loc>${origin}/</loc><lastmod>${date}</lastmod>`), /Do not fabricate/],
];

for (const [name, file, corrupt, message] of corruptions) {
    test(`verifier rejects ${name}`, async () => {
        const directory = await publication(true, 'open');
        try {
            const target = path.join(directory, file);
            await writeFile(target, corrupt(await readFile(target, 'utf8')));
            await assert.rejects(verifyBuild(directory, { launchStage: 'open' }), message);
        } finally { await rm(directory, { recursive: true, force: true }); }
    });
}
