'use client';

import { useState } from 'react';
import useSWR from 'swr';
import { Button, Card, Chip, Spinner } from '@heroui/react';
import { KeyRound, Plus } from 'lucide-react';
import { INTEGRATION_SCOPES, SCOPE_LABELS } from '@/lib/integrations/shared';
import { publicEnv } from '@/lib/public-env';
import { useTeamPolicy } from '@/hooks/use-team-policy';
import { documentationHref } from '@/lib/public-site-policy';
import { ConnectedApps } from './connected-apps';
import { IntegrationUrl, IntegrationSecret, integrationRequest, type SettingsToken } from './integration-controls';
import { RecordingWebhooks, useRecordingWebhooks } from './recording-webhooks';

type Scope = typeof INTEGRATION_SCOPES[number];

const tokensUrl = '/api/user/api-tokens';
const defaultScopes: Scope[] = ['recordings:upload', 'recordings:read'];

export function IntegrationSettings({ isAdmin, expectedSubject }: { isAdmin: boolean; expectedSubject?: string }) {
    const team = useTeamPolicy();
    const { data: tokens = [], isLoading, error: loadError, mutate: load } = useSWR(tokensUrl, url => integrationRequest<SettingsToken[]>(url, 'GET', undefined, expectedSubject));
    const webhooks = useRecordingWebhooks(expectedSubject);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [name, setName] = useState('');
    const [scopes, setScopes] = useState(defaultScopes);
    const [expiry, setExpiry] = useState('90');
    const [date, setDate] = useState('');
    const [secret, setSecret] = useState<string | null>(null);
    const permissions = INTEGRATION_SCOPES.filter(scope =>
        (scope !== 'account:usage' || publicEnv.NEXT_PUBLIC_ENABLE_BILLING) &&
        (!scope.startsWith('company:') || (isAdmin && team?.enabled)) &&
        (scope !== 'webhooks:manage' || webhooks.data?.supported));

    async function operate(path: string, method: string, body?: unknown) {
        setBusy(true);
        setError('');
        try {
            const result = await integrationRequest<{ secret?: string }>(tokensUrl + path, method, body, expectedSubject);
            if (result.secret) setSecret(result.secret);
            if (!path) {
                setName('');
                setScopes(defaultScopes);
                setExpiry('90');
                setDate('');
            }
            await load();
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Unable to save. Try again.');
        } finally {
            setBusy(false);
        }
    }

    return <div className="space-y-4">
        <Card className="border border-border bg-surface shadow-none">
            <Card.Content className="space-y-4 p-4 sm:p-5">
                <h3 className="text-lg font-semibold">Recording API</h3>
                <p className="text-sm leading-6 text-muted">Use this URL and a bearer token to connect your CRM or sync app. Uploads belong to the account that creates the token.</p>
                <IntegrationUrl kind="API" />
                <div className="space-y-2 text-sm leading-6">
                    <p>Send audio and your call ID with <code>POST /recordings</code>. Use the returned ID with <code>{'GET /recordings/{id}'}</code> to check progress and get the transcript and summary.</p>
                    {!expectedSubject && <div className="flex flex-wrap gap-x-5 gap-y-1 text-accent underline underline-offset-2">
                        <a href={`${documentationHref('integration-api')}#quick-start`} target="_blank" rel="noreferrer">Upload and transcript examples</a>
                        <a href="/api/v1/openapi.json" target="_blank" rel="noreferrer">OpenAPI reference</a>
                        <a href="#connected-apps">Connect an AI app</a>
                    </div>}
                </div>
                {error && <p role="alert" className="text-sm text-danger">{error}</p>}
                {secret ? <IntegrationSecret kind="API token" value={secret} onDismiss={() => setSecret(null)} /> :
                    <form className="space-y-4 border-t border-border pt-4" onSubmit={event => {
                        event.preventDefault();
                        const selected = scopes.filter(scope => permissions.includes(scope));
                        if (!selected.length) { setError('Select at least one permission.'); return; }
                        void operate('', 'POST', { name, scopes: selected, ...(expiry === 'never' ? { expiresAt: null } : expiry === 'custom' ? { expiresAt: new Date(`${date}T23:59:59`).toISOString() } : {}) });
                    }}>
                        <div className="grid gap-4 sm:grid-cols-2">
                            <div className="space-y-1">
                                <label htmlFor="token-name" className="text-sm font-medium">Token name</label>
                                <input id="token-name" className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base" required maxLength={100} value={name} onChange={event => setName(event.target.value)} placeholder="Sales CRM" />
                            </div>
                            <div className="space-y-1">
                                <label htmlFor="token-expiry" className="text-sm font-medium">Expiration</label>
                                <select id="token-expiry" className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base" value={expiry} onChange={event => setExpiry(event.target.value)}>
                                    <option value="90">90 days</option><option value="custom">Choose date</option><option value="never">No expiration</option>
                                </select>
                            </div>
                        </div>
                        {expiry === 'custom' && <div className="space-y-1"><label htmlFor="token-date" className="text-sm font-medium">Expiration date</label><input id="token-date" type="date" required min={new Date().toISOString().slice(0, 10)} className="min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base" value={date} onChange={event => setDate(event.target.value)} /></div>}
                        <fieldset>
                            <legend className="mb-1 text-sm font-medium">Permissions</legend>
                            <div className="grid sm:grid-cols-2 sm:gap-x-4">
                                {permissions.map(scope => (
                                    <label key={scope} className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
                                        <input type="checkbox" checked={scopes.includes(scope)}
                                            onChange={event => setScopes(event.target.checked ? [...scopes, scope] : scopes.filter(item => item !== scope))}
                                            className="size-4 shrink-0 accent-accent" />
                                        {SCOPE_LABELS[scope]}
                                    </label>
                                ))}
                            </div>
                        </fieldset>
                        <p className="text-sm leading-5 text-muted">Automatic transcription follows your account or company settings. Select “Request transcription” if the app should start it manually.</p>
                        <Button type="submit" isDisabled={busy} className="w-full sm:w-auto">{busy ? <Spinner size="sm" color="current" /> : <Plus className="size-4" />}Create token</Button>
                    </form>}
            </Card.Content>
        </Card>
        <RecordingWebhooks state={webhooks} tokens={tokens} tokensLoading={isLoading} tokenError={!!loadError} expectedSubject={expectedSubject} />
        <Card className="border border-border bg-surface shadow-none"><Card.Content className="space-y-4 p-4 sm:p-5">
            <div className="flex items-center gap-3"><KeyRound className="size-5" /><h3 className="text-lg font-semibold">Your API tokens</h3></div>
            {loadError && <p role="alert" className="text-sm text-danger">{loadError.message}</p>}
            {isLoading ? <Spinner aria-label="Loading tokens" /> : !tokens.length && !loadError ? <p className="text-sm text-muted">Create a token for each client so you can revoke them separately.</p> : tokens.map(token => {
                const expired = !!token.expiresAt && new Date(token.expiresAt) <= new Date();
                const inactive = !!token.revokedAt || expired;
                return <div key={token.id} className="space-y-3 border-t border-border pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2"><p className="break-all font-medium">{token.name}</p><Chip size="sm" color={inactive ? 'default' : 'success'}>{token.revokedAt ? 'Revoked' : expired ? 'Expired' : 'Active'}</Chip></div>
                    <p className="break-words text-sm text-muted">{token.prefix}… · {token.expiresAt ? `Expires ${new Date(token.expiresAt).toLocaleDateString()}` : 'No expiration'} · {token.lastUsedAt ? `Last used ${new Date(token.lastUsedAt).toLocaleDateString()}` : 'Never used'}</p>
                    <p className="text-sm">{token.scopes.map(scope => SCOPE_LABELS[scope]).join(', ')}</p>
                    {!inactive && <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="secondary" isDisabled={busy || !!secret} onPress={() => { if (window.confirm(`Replace the credential for ${token.name}? Update the client with the new token.`)) void operate(`/${token.id}/rotate`, 'POST', {}); }}>Rotate token</Button>
                        <Button size="sm" variant="danger-soft" isDisabled={busy || !!secret} onPress={() => { if (window.confirm(`Revoke ${token.name}? This client will lose API access and any webhooks linked to the token will stop.`)) void operate(`/${token.id}`, 'DELETE'); }}>Revoke token</Button>
                    </div>}
                </div>;
            })}
            {!isLoading && loadError && <Button size="sm" variant="secondary" onPress={() => { void load(); }}>Retry loading</Button>}
        </Card.Content></Card>
        <ConnectedApps expectedSubject={expectedSubject} />
    </div>;
}
