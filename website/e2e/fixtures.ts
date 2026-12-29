import { test as base, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.resolve(fileURLToPath(new URL('../dist/', import.meta.url)));
const contentTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
    '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2', '.xml': 'application/xml', '.txt': 'text/plain', '.md': 'text/markdown', '.mp3': 'audio/mpeg',
};

export const test = base.extend<{}, { staticOrigin: string }>({
    staticOrigin: [async ({}, use) => {
        await stat(path.join(directory, 'index.html'));
        // Port zero isolates this suite from the shared app and every existing server.
        const server = createServer(async (request, response) => {
            try {
                const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname);
                const requested = path.resolve(directory, `.${pathname === '/' ? '/index.html' : pathname}`);
                if (!requested.startsWith(`${directory}${path.sep}`)) { response.writeHead(403).end(); return; }
                const candidates = [requested, `${requested}.html`];
                let file: string | undefined;
                for (const candidate of candidates) {
                    if ((await stat(candidate).catch(() => null))?.isFile()) { file = candidate; break; }
                }
                const status = file ? 200 : 404;
                file ??= path.join(directory, '404.html');
                response.writeHead(status, { 'Content-Type': contentTypes[path.extname(file)] ?? 'application/octet-stream' });
                response.end(request.method === 'HEAD' ? undefined : await readFile(file));
            } catch { response.writeHead(500).end('Static fixture error'); }
        });
        await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Static website server did not bind.');
        try { await use(`http://127.0.0.1:${address.port}`); }
        finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    }, { scope: 'worker' }],
    baseURL: async ({ staticOrigin }, use) => { await use(staticOrigin); },
    page: async ({ page, staticOrigin }, use) => {
        await page.route('**/*', route => new URL(route.request().url()).origin === staticOrigin ? route.continue() : route.abort('blockedbyclient'));
        await use(page);
    },
});

export { expect };
