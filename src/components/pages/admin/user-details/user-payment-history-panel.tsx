import { Card, Chip, Table } from '@heroui/react';
import { ClientFormattedDate } from '@/components/client-formatted-date';
import type { BillingHistoryInvoice } from '@/lib/billing/public-types';

type UserPaymentHistoryPanelProps = {
    invoices: BillingHistoryInvoice[];
    unavailable?: boolean;
};

export function UserPaymentHistoryPanel({ invoices, unavailable }: UserPaymentHistoryPanelProps) {
    return (
        <Card>
            <Card.Header className="border-b border-border px-6 py-5">
                <div className="flex flex-col">
                    <h3 className="text-lg font-bold text-foreground">Payment history</h3>
                    <p className="text-small text-muted">The most recent payments for this user.</p>
                </div>
            </Card.Header>
            <Card.Content className="p-6">
                {unavailable ? <p role="status" className="text-muted">Payment history is temporarily unavailable.</p> : <div className="min-w-0">
                    <Table><Table.ScrollContainer><Table.Content aria-label="Payment history">
                        <Table.Header>
                                <Table.Column id="column-1" isRowHeader>Payment</Table.Column>
                                <Table.Column id="column-2">Date</Table.Column>
                                <Table.Column id="column-3">Amount</Table.Column>
                                <Table.Column id="column-4" className="text-right">Status</Table.Column>
                            </Table.Header>
                        <Table.Body renderEmptyState={() => <p className="py-6 text-center text-muted">No payments.</p>}>
                            {(
                                invoices.map((invoice) => (
                                    <Table.Row key={invoice.id} id={invoice.id}>
                                        <Table.Cell className="p-4 align-middle font-medium">{invoice.reference ?? 'Payment'}</Table.Cell>
                                        <Table.Cell className="p-4 align-middle">
                                            <ClientFormattedDate date={invoice.date} formatString="MMMM dd, yyyy" />
                                        </Table.Cell>
                                        <Table.Cell className="p-4 align-middle">{new Intl.NumberFormat('en-US', { style: 'currency', currency: invoice.currency ?? 'USD' }).format(invoice.amount)}</Table.Cell>
                                        <Table.Cell className="p-4 align-middle text-right">
                                            <Chip
                                                color={invoice.status === 'Paid' ? 'success' : invoice.status === 'Failed' ? 'danger' : 'warning'}
                                                variant="soft"
                                                size="sm"
                                            >
                                                {invoice.status}
                                            </Chip>
                                        </Table.Cell>
                                    </Table.Row>
                                ))
                            )}
                        </Table.Body>
                    </Table.Content></Table.ScrollContainer></Table>
                </div>}
            </Card.Content>
        </Card>
    );
}
