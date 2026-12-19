import { Button, Card, Chip, Spinner, Surface, Table } from '@heroui/react';
import { ReceiptText } from 'lucide-react';
import type { BillingHistoryInvoice } from '@/lib/billing/public-types';

type HistorySectionProps = {
    invoices: BillingHistoryInvoice[];
    isLoading: boolean;
    error?: string | null;
    onNewer?: () => void;
    onOlder?: () => void;
    onRetry?: () => void;
};

type BillingHistoryCardProps = {
    current: HistorySectionProps;
    onPortal?: () => void;
    isOpeningPortal?: boolean;
};

function StatusChip({ status }: { status: BillingHistoryInvoice['status'] }) {
    return (
        <Chip
            color={status === 'Paid' ? 'success' : status === 'Failed' ? 'danger' : 'warning'}
            size="sm"
            variant="soft"
        >
            {status}
        </Chip>
    );
}

function invoiceAmount(invoice: BillingHistoryInvoice) {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: invoice.currency ?? 'USD' }).format(invoice.amount);
}

function BillingHistorySection({ invoices, isLoading, error, onNewer, onOlder, onRetry }: HistorySectionProps) {
    return (
        <div className="space-y-3">
            {isLoading ? (
                <div className="flex justify-center rounded-xl border border-border bg-default-50/70 p-8">
                    <Spinner />
                </div>
            ) : error ? (
                <div role="status" className="flex items-center justify-between gap-3 rounded-xl bg-danger/10 px-4 py-3 text-sm text-danger">
                    <p>{error}</p>
                    {onRetry && <Button variant="secondary" onPress={onRetry}>Retry</Button>}
                </div>
            ) : invoices.length === 0 ? (
                <div className="rounded-xl border border-dashed border-border bg-default-50/70 px-6 py-10 text-center">
                    <p className="text-sm text-muted">{onNewer || onOlder ? 'No payments on this page' : 'No payments yet'}</p>
                </div>
            ) : (
                <>
                    <div className="grid gap-4 md:hidden">
                        {invoices.map((invoice) => (
                            <Surface key={invoice.id} variant="secondary" className="p-4">
                                <div className="flex items-start justify-between gap-3">
                                    <div>
                                        <p className="text-sm font-semibold text-foreground">{invoice.reference ?? 'Payment'}</p>
                                        <p className="text-sm text-muted">{new Date(invoice.date).toLocaleDateString()}</p>
                                    </div>
                                    <StatusChip status={invoice.status} />
                                </div>
                                <p className="mt-4 text-lg font-semibold text-foreground">{invoiceAmount(invoice)}</p>
                            </Surface>
                        ))}
                    </div>

                    <div className="hidden min-w-0 md:block">
                        <Table><Table.ScrollContainer><Table.Content aria-label="Billing history">
                            <Table.Header>
                                <Table.Column id="column-1" isRowHeader>Payment</Table.Column>
                                <Table.Column id="column-2">Date</Table.Column>
                                <Table.Column id="column-3">Amount</Table.Column>
                                <Table.Column id="column-4" className="text-right">Status</Table.Column>
                            </Table.Header>
                            <Table.Body renderEmptyState={() => <p className="py-6 text-center text-muted">No payments.</p>}>
                                {invoices.map((invoice) => (
                                    <Table.Row key={invoice.id} id={invoice.id}>
                                        <Table.Cell className="font-medium text-foreground">
                                            {invoice.reference ?? 'Payment'}
                                        </Table.Cell>
                                        <Table.Cell className="text-muted">
                                            {new Date(invoice.date).toLocaleDateString()}
                                        </Table.Cell>
                                        <Table.Cell className="text-foreground">{invoiceAmount(invoice)}</Table.Cell>
                                        <Table.Cell className="text-right">
                                            <StatusChip status={invoice.status} />
                                        </Table.Cell>
                                    </Table.Row>
                                ))}
                            </Table.Body>
                        </Table.Content></Table.ScrollContainer></Table>
                    </div>
                </>
            )}
            {!error && (onNewer || onOlder) && <nav aria-label="Payment history pages" className="mt-4 flex gap-2">
                {onNewer && <Button variant="secondary" isDisabled={isLoading} onPress={onNewer}>Newer payments</Button>}
                {onOlder && <Button variant="secondary" isDisabled={isLoading} onPress={onOlder}>Older payments</Button>}
            </nav>}
        </div>
    );
}

export function BillingHistoryCard({ current, onPortal, isOpeningPortal }: BillingHistoryCardProps) {
    return (
        <Card>
            <Card.Header className="flex flex-col items-start gap-2 border-b border-border px-5 py-5 sm:px-6">
                <div className="flex items-center gap-3">
                    <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-primary/10 text-primary">
                        <ReceiptText className="h-5 w-5" />
                    </div>
                    <div>
                        <h4 className="text-lg font-semibold text-foreground">Billing history</h4>
                    </div>
                </div>
                {onPortal && <div className="space-y-2">
                    <Button variant="secondary" isPending={isOpeningPortal} onPress={onPortal}>Open payment portal</Button>
                    <p className="text-sm text-muted">View receipts or update a payment method. Updating an overdue subscription can collect the outstanding renewal.</p>
                </div>}
            </Card.Header>
            <Card.Content className="space-y-6 p-5 sm:p-6">
                <BillingHistorySection {...current} />
            </Card.Content>
        </Card>
    );
}
