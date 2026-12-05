import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

export function parseRecordingWebhookUrl(raw: string): URL {
    const url = new URL(raw);
    const host = url.hostname;
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || host.length > 253 || isIP(host)
        || !/^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(host)
        || /(?:^|\.)(?:localhost|local|internal|invalid|test|home\.arpa)$/.test(host)) {
        throw new Error('Use a public HTTPS hostname on port 443.');
    }
    return url;
}

function blockedWebhookAddresses() {
    const blocked = new BlockList();
    const ipv4: [string, number][] = [
        ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
        ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
        ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
    ];
    for (const [base, prefix] of ipv4) blocked.addSubnet(base, prefix, 'ipv4');
    for (const [base, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
        blocked.addSubnet(base, prefix, 'ipv6');
    }
    return blocked;
}

export function selectPublicWebhookAddress(addresses: Awaited<ReturnType<typeof lookupAll>>): string | undefined {
    const blocked = blockedWebhookAddresses();
    const globalV6 = new BlockList();
    globalV6.addSubnet('2000::', 3, 'ipv6');
    if (!addresses.length || addresses.some(({ address, family }) => {
        if (family !== isIP(address)) return true;
        if (family === 4) return blocked.check(address, 'ipv4');
        return !globalV6.check(address, 'ipv6') || blocked.check(address, 'ipv6');
    })) return;
    return addresses.find(entry => entry.family === 4)?.address ?? addresses[0].address;
}

const lookupAll = (host: string) => lookup(host, { all: true });
const REQUEST_LIMIT_MS = 5000;

export async function sendRecordingWebhook(rawUrl: string, body: string, headers: Record<string, string>) {
    let url: URL;
    try { url = parseRecordingWebhookUrl(rawUrl); }
    catch { return { retry: false, code: 'destination_disallowed' } as const; }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        const addresses = await Promise.race([
            lookupAll(url.hostname),
            new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('DNS lookup timed out')), REQUEST_LIMIT_MS); }),
        ]);
        const address = selectPublicWebhookAddress(addresses);
        if (!address) return { retry: false, code: 'destination_disallowed' } as const;
        // Connect to the vetted address directly. Preserve TLS verification and
        // the Host header for the original DNS name. No redirects or proxies.
        const status = await new Promise<number>((resolve, reject) => {
            const req = request({ hostname: address, servername: url.hostname, port: 443, path: `${url.pathname}${url.search}`,
                method: 'POST', agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(REQUEST_LIMIT_MS),
                headers: { ...headers, Host: url.hostname, 'Content-Length': Buffer.byteLength(body) },
            }, response => { resolve(response.statusCode || 0); response.destroy(); });
            req.on('error', reject);
            req.end(body);
        });
        if (status >= 200 && status < 300) return { retry: false, status, code: 'delivered' } as const;
        return { retry: status === 408 || status === 429 || status >= 500, status, code: 'receiver_error' } as const;
    } catch { return { retry: true, code: 'connection_error' } as const; }
    finally { clearTimeout(timeout); }
}
