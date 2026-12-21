'use client';

import { useState } from 'react';
import { documentationHref } from '@/lib/public-site-policy';
import useSWR from 'swr';
import { Button, Card, Chip, Spinner } from '@heroui/react';
import { Link2 } from 'lucide-react';
import { authFetch } from '@/lib/api-client';
import { oauthScopeLabel } from '@/lib/oauth-scope-labels';
import { checkMcpSetup } from '@/lib/mcp/check-setup';
import { IntegrationUrl, integrationOrigin } from './integration-controls';

interface Connection {
    id: string;
    name: string;
    scopes: string[];
    createdAt: string;
    lastUsedAt: string | null;
    revokedAt: string | null;
    resources: string[];
}

function McpSetup() {
    const [pending, setPending] = useState(false);
    const [result, setResult] = useState<{ ok: boolean; message: string }>();
    async function check() {
        setPending(true);
        setResult(undefined);
        try {
            const origin = integrationOrigin();
            if (origin !== window.location.origin) throw new Error('Open Callery at its configured public URL to run this check.');
            await checkMcpSetup(origin);
            const https = window.location.protocol === 'https:';
            setResult({ ok: https, message: https
                ? 'MCP and OAuth discovery passed in this browser. Connect from your AI app to verify external access.'
                : 'Discovery passed locally. Use a public HTTPS URL to connect a hosted AI app.' });
        } catch (error) {
            setResult({ ok: false, message: error instanceof Error ? error.message : 'Could not verify MCP setup.' });
        } finally {
            setPending(false);
        }
    }
    return <>
        <p className="max-w-prose text-sm leading-6 text-muted">Paste this URL into your AI app’s custom MCP settings. Choose OAuth and sign in to this Callery instance. You don’t need an API token.</p>
        <IntegrationUrl kind="MCP" />
        <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" variant="secondary" isPending={pending} onPress={check}>Check MCP setup</Button>
            <a className="text-sm text-accent underline underline-offset-2" href={documentationHref('mcp-platforms')} target="_blank" rel="noreferrer">AI app setup and availability</a>
        </div>
        {result && <p role="status" className={`break-words text-sm ${result.ok ? 'text-foreground' : 'text-danger'}`}>{result.message}</p>}
    </>;
}

export function ConnectedApps() {
    const { data: connections = [], isLoading, error: loadError, mutate } = useSWR<Connection[]>('/api/integrations/connections', async (url: string) => {
        const response = await authFetch(url);
        const body = await response.json();
        if (!response.ok) throw new Error(body.error?.message || 'Unable to load connected apps.');
        return body.data;
    });
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    async function disconnect(connection: Connection) {
        if (!window.confirm(`Disconnect ${connection.name}? This app will lose access to your Callery account.`)) return;
        setBusy(connection.id); setError(''); setMessage('');
        try {
            const response = await authFetch(`/api/integrations/connections/${encodeURIComponent(connection.id)}`, { method: 'DELETE' });
            const body = await response.json();
            if (!response.ok) throw new Error(body.error?.message || 'Unable to disconnect this app.');
            setMessage(`${connection.name} disconnected.`);
            await mutate();
        } catch (failure) { setError(failure instanceof Error ? failure.message : 'Unable to disconnect this app.'); }
        finally { setBusy(null); }
    }
    return <Card id="connected-apps" className="scroll-mt-24 border border-border bg-surface shadow-none"><Card.Content className="space-y-4 p-4 sm:p-5">
        <div className="flex items-center gap-3"><Link2 className="size-5" /><h3 className="text-lg font-semibold">Connected apps</h3></div>
        <McpSetup />
        {(error || loadError) && <p role="alert" className="text-sm text-danger">{error || loadError.message}</p>}
        {message && <p role="status" className="text-sm text-muted">{message}</p>}
        {isLoading ? <Spinner aria-label="Loading connected apps" /> : !connections.length ? !loadError && <p className="text-sm text-muted">Once connected, apps appear here. You can disconnect each one separately.</p> : connections.map(connection => <div key={connection.id} className="space-y-3 rounded-xl border border-border p-4">
            <div className="flex flex-wrap items-center justify-between gap-2"><p className="font-medium">{connection.name}</p><Chip size="sm" color={connection.revokedAt ? 'default' : 'success'}>{connection.revokedAt ? 'Disconnected' : 'Connected'}</Chip></div>
            <p className="text-sm text-muted">Connected {new Date(connection.createdAt).toLocaleDateString()}. {connection.lastUsedAt ? `Last used ${new Date(connection.lastUsedAt).toLocaleString()}.` : 'Not used yet.'}</p>
            <ul className="list-disc space-y-1 pl-5 text-sm">{connection.scopes.map(scope => <li key={scope}>{oauthScopeLabel(scope)}</li>)}</ul>
            {!connection.revokedAt && <Button size="sm" variant="danger-soft" isDisabled={busy !== null} isPending={busy === connection.id} onPress={() => { void disconnect(connection); }}>Disconnect app</Button>}
        </div>)}
        {loadError && <Button size="sm" variant="secondary" onPress={() => { void mutate(); }}>Retry loading</Button>}
    </Card.Content></Card>;
}
