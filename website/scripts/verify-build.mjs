import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultDirectory = fileURLToPath(new URL('../dist/', import.meta.url));
async function filesWithin(directory) {
    return (await Promise.all((await readdir(directory, { withFileTypes: true })).map(async entry => {
        const file = path.join(directory, entry.name);
        return entry.isDirectory() ? filesWithin(file) : [file];
    }))).flat();
}

function decode(value) {
    return value.replace(/&(?:amp|quot|apos|lt|gt|#\d+|#x[\da-f]+);/gi, entity => {
        const named = { '&amp;': '&', '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>' };
        if (entity.startsWith('&#')) return String.fromCodePoint(parseInt(entity.slice(entity[2].toLowerCase() === 'x' ? 3 : 2, -1), entity[2].toLowerCase() === 'x' ? 16 : 10));
        return named[entity.toLowerCase()];
    });
}

function attributes(tag) {
    return Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)]
        .map(([, name, double, single]) => [name.toLowerCase(), decode(double ?? single)]));
}

function tags(html, name) {
    return [...html.matchAll(new RegExp(`<${name}\\b[^>]*>`, 'gi'))].map(([tag]) => attributes(tag));
}

function one(values, message) {
    assert.equal(values.length, 1, message);
    assert.ok(values[0]?.trim(), message);
    return values[0].trim();
}

function locations(xml) {
    return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, value]) => decode(value));
}

/** Verify the emitted publication, without reading the application's environment files. */
export async function verifyBuild(directory = defaultDirectory, { launchStage = process.env.SITE_LAUNCH_STAGE ?? 'coming-soon' } = {}) {
    assert.ok(['coming-soon', 'open'].includes(launchStage), 'Unknown website launch stage.');
    const files = await filesWithin(directory);
    const htmlFiles = files.filter(file => file.endsWith('.html'));
    const htmlByFile = new Map(await Promise.all(htmlFiles.map(async file => [file, await readFile(file, 'utf8')])));
    assert.ok(htmlFiles.length >= 12, 'Expected the public pages and initial guides.');
    const homepage = await readFile(path.join(directory, 'index.html'), 'utf8');
    const homeCanonical = one(tags(homepage, 'link').filter(tag => tag.rel === 'canonical').map(tag => tag.href), 'Homepage must have one canonical.');
    const origin = new URL(homeCanonical).origin;
    const robots = await readFile(path.join(directory, 'robots.txt'), 'utf8');
    const headers = await readFile(path.join(directory, '_headers'), 'utf8');
    const indexable = !/^Disallow:\s*\/\s*$/m.test(robots);
    if (indexable) {
        assert.match(robots, /^Allow:\s*\/\s*$/m, 'Production robots must allow crawling.');
        assert.ok(robots.includes(`Sitemap: ${origin}/sitemap-index.xml`), 'Robots must name the canonical sitemap.');
        assert.doesNotMatch(headers, /X-Robots-Tag:\s*noindex/i, 'Production headers must not disable indexing.');
    } else {
        assert.match(headers, /X-Robots-Tag: noindex, nofollow/, 'Non-indexable builds need the response header.');
    }

    const titles = new Set();
    const descriptions = new Set();
    const expectedSitemap = new Map();
    let verifiedLinks = 0;
    for (const file of htmlFiles) {
        const html = htmlByFile.get(file);
        const relative = path.relative(directory, file).split(path.sep).join('/');
        const pathname = relative === 'index.html' ? '/' : `/${relative.slice(0, -5)}`;
        const pageUrl = new URL(pathname, origin);
        const label = relative;
        assert.match(html, /<html\b[^>]*lang="en"/, `${label}: page language is missing.`);
        const title = decode(one([...html.matchAll(/<title>([^<]*)<\/title>/gi)].map(([, value]) => value), `${label}: title must appear once and be nonempty.`));
        const meta = tags(html, 'meta');
        const metadata = name => one(meta.filter(tag => tag.name === name || tag.property === name).map(tag => tag.content), `${label}: ${name} must appear once and be nonempty.`);
        const description = metadata('description');
        assert.ok(!titles.has(title), `${label}: duplicate page title: ${title}`);
        assert.ok(!descriptions.has(description), `${label}: duplicate page description.`);
        titles.add(title);
        descriptions.add(description);
        assert.equal(one(tags(html, 'link').filter(tag => tag.rel === 'canonical').map(tag => tag.href), `${label}: canonical must appear once.`), pageUrl.href, `${label}: canonical must match its emitted path.`);
        for (const property of ['og:title', 'twitter:title']) assert.equal(metadata(property), title, `${label}: ${property} must match the title.`);
        for (const property of ['og:description', 'twitter:description']) assert.equal(metadata(property), description, `${label}: ${property} must match the description.`);
        assert.equal(metadata('og:url'), pageUrl.href, `${label}: social URL must match the canonical.`);
        const image = new URL(metadata('og:image'));
        assert.equal(image.origin, origin, `${label}: social image must use the website origin.`);
        assert.ok((await stat(path.join(directory, decodeURIComponent(image.pathname))).catch(() => null))?.isFile(), `${label}: social image is missing.`);
        assert.match(html, /<main\b/, `${label}: main landmark is missing.`);
        const headings = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)].map(([, value]) => value.replace(/<[^>]*>/g, ' ').trim());
        one(headings, `${label}: exactly one nonempty H1 is required.`);
        const excluded = pathname === '/404' || (launchStage === 'coming-soon' && pathname === '/pricing');
        assert.match(metadata('robots'), indexable && !excluded ? /^index,\s*follow(?:,|$)/ : /^noindex,\s*nofollow(?:,|$)/, `${label}: robots metadata disagrees with publication state.`);

        const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
            .filter(([, tag]) => attributes(tag).type === 'application/ld+json');
        assert.ok(scripts.length > 0, `${label}: structured data is missing.`);
        const nodes = scripts.flatMap(([, , data]) => {
            const schema = JSON.parse(data);
            assert.equal(schema['@context'], 'https://schema.org', `${label}: unexpected schema context.`);
            assert.ok(Array.isArray(schema['@graph']) && schema['@graph'].length > 0, `${label}: structured data graph is empty.`);
            return schema['@graph'];
        });
        for (const type of ['Organization', 'WebSite']) {
            assert.ok(nodes.some(node => node['@type'] === type && node.name?.trim() && node.url === `${origin}/`), `${label}: ${type} identity is missing from structured data.`);
        }
        assert.ok(nodes.every(node => typeof node['@type'] === 'string' && node['@type'].trim()), `${label}: structured data contains an untyped node.`);
        let lastmod;
        if (pathname.startsWith('/guides/')) {
            const article = nodes.find(node => node['@type'] === 'Article');
            assert.ok(article?.headline?.trim() && article.mainEntityOfPage === pageUrl.href, `${label}: guide article identity is missing.`);
            const date = article.dateModified ?? article.datePublished;
            assert.ok(typeof date === 'string' && !Number.isNaN(Date.parse(date)), `${label}: guide publication date is missing.`);
            lastmod = new Date(date).toISOString();
        }
        if (!excluded) expectedSitemap.set(pageUrl.href, lastmod);

        for (const [, attribute] of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
            const url = new URL(decode(attribute), pageUrl);
            if (url.origin !== origin || url.pathname === '/404') continue;
            const local = path.join(directory, decodeURIComponent(url.pathname));
            const candidates = [local, `${local}.html`, path.join(local, 'index.html')];
            const matches = await Promise.all(candidates.map(candidate => stat(candidate).then(info => info.isFile(), () => false)));
            assert.ok(matches.some(Boolean), `Broken local asset/link ${attribute} in ${relative}`);
            const targetHtml = htmlByFile.get(candidates[matches.indexOf(true)]);
            if (url.hash && targetHtml) {
                const id = decodeURIComponent(url.hash.slice(1));
                assert.ok([...targetHtml.matchAll(/\bid="([^"]+)"/g)].some(([, value]) => decode(value) === id), `Broken local fragment ${attribute} in ${relative}`);
            }
            verifiedLinks++;
        }
    }

    const sitemapIndex = await readFile(path.join(directory, 'sitemap-index.xml'), 'utf8');
    const sitemapFiles = locations(sitemapIndex);
    assert.ok(sitemapFiles.length > 0, 'Sitemap index must contain a sitemap.');
    const listed = new Set();
    for (const location of sitemapFiles) {
        const url = new URL(location);
        assert.equal(url.origin, origin, 'Sitemap index must use the canonical origin.');
        const xml = await readFile(path.join(directory, decodeURIComponent(url.pathname)), 'utf8');
        for (const [, entry] of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
            const location = one(locations(entry), 'Sitemap URL must have one location.');
            assert.ok(expectedSitemap.has(location), `Unexpected sitemap URL: ${location}`);
            assert.ok(!listed.has(location), `Duplicate sitemap URL: ${location}`);
            listed.add(location);
            const dates = [...entry.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map(([, value]) => value);
            const expectedDate = expectedSitemap.get(location);
            if (expectedDate) {
                assert.equal(dates.length, 1, `Guide sitemap date is missing: ${location}`);
                assert.equal(new Date(dates[0]).toISOString(), expectedDate, `Guide sitemap date disagrees with its article: ${location}`);
            } else assert.equal(dates.length, 0, `Do not fabricate a modification date for ${location}`);
        }
    }
    assert.deepEqual([...listed].sort(), [...expectedSitemap.keys()].sort(), 'Sitemap must list every eligible page exactly once.');
    assert.equal(files.some(file => /(?:^|\/)(?:sw\.js|manifest\.json)$/.test(file)), false, 'App PWA assets do not belong in the marketing build.');
    return { pages: htmlFiles.length, sitemapUrls: listed.size, links: verifiedLinks };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
    const result = await verifyBuild();
    console.log(`Verified ${result.pages} static pages, canonical metadata, JSON-LD, ${result.sitemapUrls} sitemap URLs, and ${result.links} local links/assets.`);
}
