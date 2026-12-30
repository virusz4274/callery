'use client';

import { useState } from 'react';
import { Button, Card, Spinner } from '@heroui/react';
import { Webhook } from 'lucide-react';
import useSWR from 'swr';
import { integrationRequest, IntegrationSecret, type SettingsToken } from './integration-controls';

const endpoint = '/api/user/recording-webhooks';
interface Destination { id: string; url: string; tokenId: string }
interface WebhookSettings { supported: boolean; webhooks: Destination[] }
interface TestResult { delivered: boolean; httpStatus: number | null }

export function useRecordingWebhooks(expectedSubject?: string) {
    return useSWR(endpoint, url => integrationRequest<WebhookSettings>(url, 'GET', undefined, expectedSubject));
}

export function RecordingWebhooks({ state, tokens, tokensLoading, tokenError, expectedSubject }: {
    expectedSubject?: string;
    state: ReturnType<typeof useRecordingWebhooks>;
    tokens: SettingsToken[];
    tokensLoading: boolean;
    tokenError: boolean;
}) {
    const { data, isLoading, error: loadError, mutate } = state;
    const [url, setUrl] = useState('');
    const [selection, setSelection] = useState('');
    const [secret, setSecret] = useState('');
    const [busy, setBusy] = useState('');
    const [error, setError] = useState('');
    const [test, setTest] = useState<(TestResult & { id: string }) | null>(null);

    const available = tokens.filter(token => token.scopes.includes('webhooks:manage') &&
        !token.revokedAt && (!token.expiresAt || new Date(token.expiresAt) > new Date()));
    const tokenId = selection || available[0]?.id || '';

    async function operate(action: 'create' | 'test' | 'remove', id = '') {
        if (action === 'remove' && !window.confirm('Remove this webhook and its delivery history?')) return;
        setBusy(action + id);
        setError('');
        setTest(null);
        try {
            if (action === 'test') {
                const result = await integrationRequest<TestResult>(`${endpoint}/${id}/test`, 'POST', {}, expectedSubject);
                setTest({ ...result, id });
                return;
            }
            if (action === 'create') {
                const result = await integrationRequest<{ signingSecret: string }>(endpoint, 'POST', { url: url.trim(), tokenId }, expectedSubject);
                setSecret(result.signingSecret);
                setUrl('');
                setSelection('');
            } else {
                await integrationRequest(`${endpoint}/${id}`, 'DELETE', undefined, expectedSubject);
            }
            await mutate();
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : 'Webhook request failed. Try again.');
        } finally {
            setBusy('');
        }
    }

    return <Card className="border border-border bg-surface shadow-none">
        <Card.Content className="space-y-4 p-4 sm:p-5">
            <div className="flex items-center gap-3"><Webhook className="size-5" /><h3 className="text-lg font-semibold">Webhooks</h3></div>
            {isLoading && <Spinner aria-label="Loading webhooks" />}
            {loadError && <div className="space-y-2">
                <p role="alert" className="text-sm text-danger">Unable to load webhooks.</p>
                <Button size="sm" variant="secondary" onPress={() => { void mutate(); }}>Retry loading webhooks</Button>
            </div>}
            {data?.supported === false && <p className="text-sm text-muted">This server doesn’t send webhooks. Check <code>POST /recordings/status</code> for updates instead.</p>}
            {data?.supported && <>
                <p className="text-sm leading-6 text-muted">Optionally notify your CRM when processing finishes, fails or needs review, or when a recording is deleted. Events cover this account and contain no audio or transcript.</p>
                {secret ? <IntegrationSecret kind="signing secret" value={secret} onDismiss={() => setSecret('')} /> :
                    tokensLoading ? <Spinner aria-label="Loading webhook tokens" /> :
                    tokenError ? <p className="text-sm text-muted">Reload your API tokens below to add a webhook.</p> :
                    !available.length ? <p className="text-sm">To add a destination, create a token with <strong>Manage recording webhooks</strong> above.</p> :
                    <form className="space-y-3" onSubmit={event => { event.preventDefault(); void operate('create'); }}>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <label className="min-w-0 space-y-1 text-sm font-medium">
                                <span>Webhook URL</span>
                                <input type="url" required maxLength={2048} autoComplete="off" placeholder="https://crm.example.com/callery"
                                    className="block min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base font-normal"
                                    value={url} onChange={event => setUrl(event.target.value)} />
                            </label>
                            <label className="min-w-0 space-y-1 text-sm font-medium">
                                <span>Webhook token</span>
                                <select required className="block min-h-11 w-full rounded-lg border border-border bg-background px-3 text-base font-normal"
                                    value={tokenId} onChange={event => setSelection(event.target.value)}>
                                    {!available.some(token => token.id === tokenId) && <option value={tokenId} disabled>Choose an active token</option>}
                                    {available.map(token => <option key={token.id} value={token.id}>{token.name} ({token.prefix}…)</option>)}
                                </select>
                            </label>
                        </div>
                        <p className="text-sm text-muted">Use a public HTTPS address. Delivery stops if the token expires or is revoked.</p>
                        <Button type="submit" size="sm" variant="secondary" isPending={busy === 'create'}
                            isDisabled={!!busy || !available.some(token => token.id === tokenId)}>Add webhook</Button>
                    </form>}
                {error && <p role="alert" className="text-sm text-danger">{error}</p>}
                {data.webhooks.map(hook => {
                    const token = tokens.find(item => item.id === hook.tokenId);
                    const inactive = token && !available.includes(token);
                    return <div key={hook.id} className="space-y-2 border-t border-border pt-4">
                        <p className="break-all text-sm font-medium">{hook.url}</p>
                        <p className="break-words text-sm text-muted">{token?.name}{inactive && ' · Delivery stopped. The token expired or was revoked.'}</p>
                        <div className="flex flex-wrap gap-2">
                            <Button size="sm" variant="secondary" isDisabled={!!busy || inactive} isPending={busy === 'test' + hook.id}
                                onPress={() => operate('test', hook.id)}>Send test</Button>
                            <Button size="sm" variant="danger-soft" isDisabled={!!busy || !!secret} isPending={busy === 'remove' + hook.id}
                                onPress={() => operate('remove', hook.id)}>Remove webhook</Button>
                        </div>
                        {test?.id === hook.id && <p role="status" className={test.delivered ? 'text-sm font-medium' : 'text-sm text-danger'}>
                            {test.delivered ? `Test delivered (HTTP ${test.httpStatus}).` : test.httpStatus
                                ? `Test failed (HTTP ${test.httpStatus}). Check that the receiver accepts webhook.test events.`
                                : 'Test failed. Check that the HTTPS address is public and reachable.'}
                        </p>}
                    </div>;
                })}
            </>}
        </Card.Content>
    </Card>;
}
