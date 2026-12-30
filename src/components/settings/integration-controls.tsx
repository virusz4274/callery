'use client';

import { Button } from '@heroui/react';
import { Copy } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useToast } from '@/components/toast-provider';
import { authFetch } from '@/lib/api-client';
import { publicEnv } from '@/lib/public-env';
import type { tokenResponse } from '@/lib/integrations/tokens';

export type SettingsToken = ReturnType<typeof tokenResponse>;

export async function integrationRequest<T>(url: string, method = 'GET', body?: unknown, expectedSubject?: string): Promise<T> {
    const response = await authFetch(url, {
        method,
        headers: {
            ...(expectedSubject && { 'X-Callery-Expected-Subject': expectedSubject }),
            ...(body !== undefined && { 'Content-Type': 'application/json' }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || 'Unable to update integration settings.');
    return result.data;
}

export function CopyButton({ value, label }: { value: string; label: string }) {
    const { toast } = useToast();
    async function copy() {
        try {
            await navigator.clipboard.writeText(value);
            toast({ title: 'Copied to clipboard', status: 'success' });
        } catch {
            toast({ title: 'Clipboard unavailable. Select the text and copy it manually.', status: 'danger' });
        }
    }
    return <Button type="button" size="sm" variant="secondary" onPress={copy}><Copy className="size-4" />{label}</Button>;
}

export function integrationOrigin() {
    return new URL(publicEnv.NEXT_PUBLIC_APP_URL || window.location.origin).origin;
}

export function IntegrationUrl({ kind }: { kind: 'API' | 'MCP' }) {
    const path = kind === 'MCP' ? '/mcp/v1' : '/api/v1';
    const url = integrationOrigin() + path;
    return <div className="flex flex-col items-start gap-3 rounded-lg bg-surface-secondary p-3 sm:flex-row sm:items-center">
        <div className="w-full min-w-0 sm:flex-1">
            <p className="text-sm font-medium">{kind} URL</p>
            <code className="select-all break-all text-sm">{url}</code>
        </div>
        <CopyButton value={url} label={`Copy ${kind} URL`} />
    </div>;
}

export function IntegrationSecret({ value, kind, onDismiss }: {
    value: string; kind: 'API token' | 'signing secret'; onDismiss: () => void;
}) {
    const panel = useRef<HTMLDivElement>(null);
    useEffect(() => { panel.current?.focus(); }, [value]);
    return (
        <div ref={panel} tabIndex={-1} className="scroll-mt-24 space-y-3 rounded-xl border border-warning/40 bg-warning/10 p-4">
            <p className="text-sm font-medium">Save your {kind} now. It will only appear once.</p>
            <code className="block select-all break-all text-sm">{value}</code>
            <div className="flex flex-wrap gap-2">
                <CopyButton value={value} label={kind === 'API token' ? 'Copy token' : 'Copy secret'} />
                <Button type="button" size="sm" onPress={onDismiss}>I’ve saved it</Button>
            </div>
        </div>
    );
}
