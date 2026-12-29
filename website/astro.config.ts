import { defineConfig } from 'astro/config';
import sitemap from '@astrojs/sitemap';
import { satteri } from '@astrojs/markdown-satteri';
import { writeFile } from 'node:fs/promises';
import { documentationPages } from './src/lib/documentation';
import { siteConfig, siteUrl } from './src/lib/site';
import { documentationLinksPlugin } from './src/lib/documentation-links';
import { guideLastmod } from './src/lib/sitemap-dates';

let outputDirectory = new URL('./dist/', import.meta.url);

export default defineConfig({
    site: siteConfig.origin,
    output: 'static',
    trailingSlash: 'never',
    build: { format: 'file' },
    markdown: { processor: satteri({ mdastPlugins: [documentationLinksPlugin] }) },
    integrations: [
        sitemap({
            filter: page => {
                const pathname = new URL(page).pathname.replace(/\/$/, '');
                return pathname !== '/404' && !(siteConfig.comingSoon && pathname === '/pricing');
            },
            serialize: async item => {
                const lastmod = await guideLastmod(item.url, outputDirectory);
                return lastmod ? { ...item, lastmod } : item;
            },
        }),
        {
            name: 'callery-static-headers',
            hooks: {
                'astro:config:done': ({ config }) => { outputDirectory = config.outDir; },
                'astro:build:done': async ({ dir }) => {
                    const alternateHeaders = documentationPages.map(({ slug }) =>
                        `/docs/${slug}.md\n  Content-Type: text/markdown; charset=utf-8\n  Link: <${siteUrl(`/docs/${slug}`)}>; rel="canonical"\n`,
                    ).join('');
                    await writeFile(new URL('_headers', dir),
                        `/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: strict-origin-when-cross-origin\n  X-Frame-Options: DENY\n${siteConfig.indexable ? '' : '  X-Robots-Tag: noindex, nofollow\n'}\n/_astro/*\n  Cache-Control: public, max-age=31536000, immutable\n${alternateHeaders}`);
                },
            },
        },
    ],
    devToolbar: { enabled: false },
});
