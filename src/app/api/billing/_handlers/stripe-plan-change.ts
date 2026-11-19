import { NextResponse } from 'next/server';
import { getMongoDb } from '@/lib/mongodb';
import { billingErrorResponse } from '@/lib/stripe/http';
import { BILLING_OPERATIONS, applyPlanChange, cancelPlanChange, createPlanChangePreview, operationSummary, type BillingChangeOperation } from '@/lib/stripe/plan-change';
import { publicBillingOperation, publicPlanChangeQuote } from './public-projection';

export async function previewStripePlanChange(subject: string, planKey: string, legacy: boolean) {
    try {
        const quote = await createPlanChangePreview(subject, planKey);
        return NextResponse.json(legacy ? quote : publicPlanChangeQuote(quote));
    } catch (error) { return billingErrorResponse(error); }
}

export async function confirmStripePlanChange(subject: string, previewId: string, storageOverageConsent: boolean, legacy: boolean) {
    try {
        const operation = await applyPlanChange(subject, previewId, storageOverageConsent);
        return NextResponse.json(legacy ? operation : publicBillingOperation(operation));
    } catch (error) { return billingErrorResponse(error); }
}

export async function cancelStripePlanChange(subject: string, previewId: string) {
    try {
        await cancelPlanChange(subject, previewId);
        return NextResponse.json({ canceled: true });
    } catch (error) { return billingErrorResponse(error); }
}

export async function readStripePlanChange(subject: string, id: string, legacy: boolean) {
    try {
        const db = await getMongoDb();
        const operation = await db.collection<BillingChangeOperation>(BILLING_OPERATIONS).findOne({ _id: id, authSubject: subject });
        if (!operation) return NextResponse.json({ error: 'Billing change not found.' }, { status: 404 });
        const summary = operationSummary(operation);
        return NextResponse.json({
            ...(legacy ? summary : publicBillingOperation(summary)),
            canCancel: operation.state === 'scheduled' || !operation.remoteStartedAt && ['quoted', 'draining'].includes(operation.state),
            ...(!['applied', 'canceled'].includes(operation.state)
                ? { preview: legacy ? operation.preview : publicPlanChangeQuote(operation.preview) } : {}),
        }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) { return billingErrorResponse(error); }
}
