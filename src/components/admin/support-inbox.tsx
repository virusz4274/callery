'use client';

import { useState, useTransition } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button, Card, Chip, Label, ListBox, Modal, Select, Spinner } from '@heroui/react';
import { getSupportMessageDetail, retrySupportMessage } from '@/app/actions/admin-support';
import { SUPPORT_STATUS_LABELS } from '@/lib/support-inbox';
import type { SupportInboxItem } from '@/lib/support-inbox';
import { AdminFeedback } from './admin-feedback';

type Detail = Awaited<ReturnType<typeof getSupportMessageDetail>>;
type Data = { messages: SupportInboxItem[]; total: number; page: number; totalPages: number };

export function SupportInbox({ data, status }: { data: Data | null; status: string }) {
    const router = useRouter();
    const search = useSearchParams();
    const [pending, startTransition] = useTransition();
    const [detail, setDetail] = useState<Detail | null>(null);
    const [opening, setOpening] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [deliveryError, setDeliveryError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [acknowledged, setAcknowledged] = useState(false);
    const [queueing, setQueueing] = useState(false);
    const navigate = (page: number, nextStatus = status) => {
        const params = new URLSearchParams(search);
        params.set('page', String(page));
        if (nextStatus === 'all') params.delete('status'); else params.set('status', nextStatus);
        startTransition(() => router.push(`/admin/support?${params}`));
    };
    const open = async (id: string) => {
        setOpening(id); setError(null); setDeliveryError(null); setAcknowledged(false);
        try { setDetail(await getSupportMessageDetail(id)); }
        catch { setError('Could not load this request. Try opening it again.'); }
        finally { setOpening(null); }
    };
    const queue = async () => {
        if (!detail?.retryRecipient) return;
        setQueueing(true); setDeliveryError(null);
        try {
            const result = await retrySupportMessage({ id: detail.id, generation: detail.generation, recipient: detail.retryRecipient, acknowledgeDuplicate: acknowledged });
            if (!result.success) { setDeliveryError(result.error); return; }
            setDetail(null); setNotice('Email delivery queued.'); startTransition(() => router.refresh());
        } catch { setDeliveryError('Could not queue delivery. Try again.'); }
        finally { setQueueing(false); }
    };
    return <>
        <Card className="gap-4 p-4 sm:p-5">
            <div className="flex flex-wrap items-end justify-between gap-3">
                <Select aria-label="Delivery status" className="w-full sm:w-64" selectedKey={status} onSelectionChange={key => { if (key) navigate(1, String(key)); }}>
                    <Label>Delivery status</Label><Select.Trigger className="min-h-11"><Select.Value /><Select.Indicator /></Select.Trigger>
                    <Select.Popover><ListBox><ListBox.Item id="all" textValue="All requests">All requests</ListBox.Item>
                        {Object.entries(SUPPORT_STATUS_LABELS).map(([key, label]) => <ListBox.Item key={key} id={key} textValue={label}>{label}</ListBox.Item>)}
                    </ListBox></Select.Popover>
                </Select>
                <Button variant="secondary" onPress={() => startTransition(() => router.refresh())} isPending={pending}>Refresh</Button>
            </div>
            {notice && <p role="status" className="text-sm text-success">{notice}</p>}
            {error && <p role="alert" className="text-sm text-danger">{error}</p>}
            {!data ? <AdminFeedback title="Could not load support requests" message="Try loading the inbox again." pending={pending} onRetry={() => startTransition(() => router.refresh())} />
                : <>
                    <p aria-live="polite" className="text-sm text-muted">{data.total} saved requests</p>
                    {!data.messages.length ? <p className="py-8 text-center text-muted">No support requests match this filter.</p> : <ul className="divide-y divide-border">
                        {data.messages.map(item => <li key={item.id} className="flex min-w-0 flex-wrap items-start justify-between gap-3 py-4">
                            <div className="min-w-0 flex-1 space-y-1"><h2 className="break-words font-semibold">{item.subject}</h2>
                                <p className="break-words text-sm text-muted">{item.name} · {item.email}</p>
                                <p className="text-xs text-muted"><time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time></p>
                                <div className="flex flex-wrap items-center gap-2 pt-1"><Chip size="sm" variant="soft" color={item.status === 'sent' ? 'success' : item.status === 'needs_review' || item.status === 'failed' ? 'warning' : 'default'}>{item.label}</Chip>
                                    <span className="text-xs text-muted">{item.attempts} delivery attempts</span></div>
                                {item.nextAttemptAt && <p className="text-xs text-muted">Next attempt: {new Date(item.nextAttemptAt).toLocaleString()}</p>}
                            </div>
                            <Button variant="secondary" isDisabled={opening !== null} onPress={() => void open(item.id)} aria-label={`Read request: ${item.subject}`}>{opening === item.id ? <Spinner size="sm" /> : 'Read request'}</Button>
                        </li>)}
                    </ul>}
                    {data.totalPages > 1 && <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
                        <Button variant="secondary" isDisabled={pending || data.page <= 1} onPress={() => navigate(data.page - 1)}>Previous</Button>
                        <span className="text-sm text-muted">Page {data.page} of {data.totalPages}</span>
                        <Button variant="secondary" isDisabled={pending || data.page >= data.totalPages} onPress={() => navigate(data.page + 1)}>Next</Button>
                    </div>}
                </>}
        </Card>
        {detail && <Modal.Backdrop isOpen onOpenChange={isOpen => { if (!isOpen && !queueing) setDetail(null); }} isDismissable={!queueing}>
            <Modal.Container size="lg" scroll="inside"><Modal.Dialog className="p-0">
                <Modal.CloseTrigger className="size-11" isDisabled={queueing} aria-label="Close request" />
                <Modal.Header className="min-h-16 px-5 py-4 pr-16"><Modal.Heading className="break-words">{detail.subject}</Modal.Heading></Modal.Header>
                <Modal.Body className="space-y-4 px-5 py-4">
                    <p className="break-words text-sm text-muted">{detail.name} · {detail.email}</p>
                    <p className="whitespace-pre-wrap break-words text-sm leading-6">{detail.message}</p>
                    <div className="space-y-2 border-t border-border pt-4 text-sm"><p>{detail.label} · {detail.attempts} delivery attempts</p>
                        {detail.recipient && <p className="break-words text-muted">Previous recipient: {detail.recipient}</p>}
                        {detail.reason && <p className="text-muted">{detail.reason}</p>}
                        {detail.canRetry && (detail.retryRecipient ? <p className="break-words">Queue an email to {detail.retryRecipient}.</p> : <p>Configure support email before queueing delivery.</p>)}
                        {detail.canRetry && detail.duplicateWarning && <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-warning/40 p-3"><input type="checkbox" className="mt-1 size-4 shrink-0 accent-current" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} />
                            <span>A previous email may already have been delivered. I understand retrying can send a duplicate.</span></label>}
                    </div>
                    {deliveryError && <p role="alert" className="text-sm text-danger">{deliveryError}</p>}
                </Modal.Body>
                <Modal.Footer className="flex-wrap gap-2 border-t border-border px-5 py-4"><Button variant="secondary" isDisabled={queueing} onPress={() => setDetail(null)}>Close</Button>
                    {detail.canRetry && <Button onPress={() => void queue()} isPending={queueing} isDisabled={!detail.retryRecipient || (detail.duplicateWarning && !acknowledged)}>Queue email delivery</Button>}
                </Modal.Footer>
            </Modal.Dialog></Modal.Container>
        </Modal.Backdrop>}
    </>;
}
