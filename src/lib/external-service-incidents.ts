import * as Sentry from '@sentry/nextjs';
import { createHash } from 'node:crypto';
import { MongoServerError, ObjectId } from 'mongodb';
import type {
    ExternalServiceIncident,
    ExternalServiceIncidentResponse,
    User,
} from '@/lib/db/types';
import type { ExternalServiceIncidentErrorKind, ExternalServiceIncidentSeverity } from '@/lib/db/types';
import { classifyExternalServiceError, type IncidentClassification } from '@/lib/external-service-incident-classification';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { logger } from '@/lib/logger';
import { createNotification } from '@/lib/notifications';
import { sendNotificationEmail } from '@/lib/email';

const DEFAULT_INCIDENT_COOLDOWN_MS = 30 * 60 * 1000;
const STALE_INCIDENT_AFTER_MS = 6 * 60 * 60 * 1000;
const TRANSIENT_ESCALATION_THRESHOLD = 3;

const TRANSIENT_ERROR_KINDS = new Set<ExternalServiceIncidentErrorKind>([
    'quota',
    'rate_limit',
    'network',
    'timeout',
    'upstream_5xx',
]);

export type IncidentContext = Record<string, unknown>;

export type ReportExternalServiceIncidentInput = {
    provider: string;
    service?: string;
    operation: string;
    context?: IncidentContext;
    notifyAdmins?: boolean;
    cooldownMs?: number;
} & (
    | { error: unknown; classification?: never }
    | { classification: IncidentClassification; error?: never }
);

export type ResolveExternalServiceIncidentInput = {
    provider: string;
    operation: string;
};

function escapeHtml(input: string): string {
    return input
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeLabel(value: string): string {
    return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

function buildDedupeKey(
    provider: string,
    operation: string,
    errorKind: ExternalServiceIncidentErrorKind
): string {
    return `${normalizeLabel(provider)}:${normalizeLabel(operation)}:${errorKind}`;
}

export { classifyExternalServiceError } from '@/lib/external-service-incident-classification';

function buildSentryFingerprint(provider: string, operation: string, errorKind: ExternalServiceIncidentErrorKind) {
    return ['external-service', normalizeLabel(provider), normalizeLabel(operation), errorKind];
}

function captureIncidentInSentry(
    provider: string,
    service: string,
    operation: string,
    classification: IncidentClassification,
    error: unknown,
    context?: IncidentContext
): string | undefined {
    return Sentry.withScope((scope) => {
        scope.setLevel(classification.severity === 'down' ? 'error' : 'warning');
        scope.setTag('incident.type', 'external_service');
        scope.setTag('provider', normalizeLabel(provider));
        scope.setTag('service', normalizeLabel(service));
        scope.setTag('operation', normalizeLabel(operation));
        scope.setTag('error_kind', classification.errorKind);
        scope.setTag('retryable', String(classification.retryable));

        if (classification.httpStatus) {
            scope.setTag('http_status', String(classification.httpStatus));
        }

        scope.setFingerprint(buildSentryFingerprint(provider, operation, classification.errorKind));
        scope.setContext('external_service', {
            provider,
            service,
            operation,
            httpStatus: classification.httpStatus,
            retryable: classification.retryable,
            ...context,
        });

        if (error instanceof Error) {
            return Sentry.captureException(error);
        }

        return Sentry.captureMessage(classification.message, classification.severity === 'down' ? 'error' : 'warning');
    });
}

function toExternalServiceIncidentResponse(
    incident: ExternalServiceIncident
): ExternalServiceIncidentResponse {
    return {
        id: incident._id.toString(),
        provider: incident.provider,
        service: incident.service,
        operation: incident.operation,
        errorKind: incident.errorKind,
        severity: incident.severity,
        status: incident.status,
        retryable: incident.retryable,
        httpStatus: incident.httpStatus,
        dedupeKey: incident.dedupeKey,
        message: incident.message,
        firstSeenAt: incident.firstSeenAt.toISOString(),
        lastSeenAt: incident.lastSeenAt.toISOString(),
        occurrenceCount: incident.occurrenceCount,
        cooldownUntil: incident.cooldownUntil.toISOString(),
        monitoringEventId: incident.monitoringEventId,
        sampleContext: incident.sampleContext,
        resolvedAt: incident.resolvedAt?.toISOString(),
        staleAt: incident.staleAt?.toISOString(),
        createdAt: incident.createdAt.toISOString(),
        updatedAt: incident.updatedAt.toISOString(),
    };
}

async function notifyAdminsAboutIncident(incident: ExternalServiceIncident): Promise<void> {
    const db = await getMongoDb();
    const admins = await db
        .collection<User>(Collections.USERS)
        .find({ role: 'admin', disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
            teamInvitationPending: { $ne: true } }, { projection: { _id: 1, email: 1, firstName: 1, name: 1 } })
        .toArray();

    if (admins.length === 0) {
        return;
    }

    const severityLabel = incident.severity === 'down' ? 'down' : 'degraded';
    const title = `${incident.service} ${severityLabel}`;
    const message = `${incident.operation.replace(/_/g, ' ')} is failing (${incident.errorKind}). ${incident.message.slice(0, 180)}`;
    const escapedService = escapeHtml(incident.service);
    const escapedOperation = escapeHtml(incident.operation.replace(/_/g, ' '));
    const escapedErrorKind = escapeHtml(incident.errorKind);
    const escapedMessage = escapeHtml(incident.message);
    const sampleContext = incident.sampleContext ? escapeHtml(JSON.stringify(incident.sampleContext, null, 2)) : '';

    const notificationJobs = admins.map((admin) =>
        createNotification(
            admin._id,
            incident.severity === 'down' ? 'error' : 'warning',
            title,
            message,
            '/admin'
        )
    );

    const emailJobs = admins
        .filter((admin) => Boolean(admin.email))
        .map((admin) =>
            sendNotificationEmail({
                to: admin.email,
                subject: `[Callery] Service incident: ${incident.service} ${severityLabel}`,
                html: `
                    <h2>Service incident detected</h2>
                    <p>Hello ${escapeHtml(admin.firstName || admin.name || 'Admin')},</p>
                    <p>An external service incident was recorded in Callery.</p>
                    <ul>
                        <li><strong>Service:</strong> ${escapedService}</li>
                        <li><strong>Operation:</strong> ${escapedOperation}</li>
                        <li><strong>Severity:</strong> ${escapeHtml(severityLabel)}</li>
                        <li><strong>Error kind:</strong> ${escapedErrorKind}</li>
                        <li><strong>First seen:</strong> ${incident.firstSeenAt.toISOString()}</li>
                        <li><strong>Last seen:</strong> ${incident.lastSeenAt.toISOString()}</li>
                        <li><strong>Occurrences:</strong> ${incident.occurrenceCount}</li>
                    </ul>
                    <p><strong>Message:</strong> ${escapedMessage}</p>
                    ${sampleContext ? `<p><strong>Context:</strong></p><pre>${sampleContext}</pre>` : ''}
                    <p>Open the admin dashboard to monitor or clear the incident.</p>
                `,
            })
        );

    await Promise.allSettled(notificationJobs);
    await Promise.allSettled(emailJobs);
}

function shouldEscalateSeverity(
    classification: IncidentClassification,
    occurrenceCount: number
): ExternalServiceIncidentSeverity {
    if (classification.severity === 'down') {
        return 'down';
    }

    if (TRANSIENT_ERROR_KINDS.has(classification.errorKind) && occurrenceCount >= TRANSIENT_ESCALATION_THRESHOLD) {
        return 'down';
    }

    return classification.severity;
}

export async function reportExternalServiceIncident(
    input: ReportExternalServiceIncidentInput
): Promise<ExternalServiceIncidentResponse> {
    const classification = input.classification ?? classifyExternalServiceError(input.error);
    const provider = input.provider;
    const service = input.service || input.provider;
    const operation = input.operation;
    const cooldownMs = input.cooldownMs ?? DEFAULT_INCIDENT_COOLDOWN_MS;
    const dedupeKey = buildDedupeKey(provider, operation, classification.errorKind);
    const now = new Date();
    const db = await getMongoDb();
    const incidents = db.collection<ExternalServiceIncident>(Collections.EXTERNAL_SERVICE_INCIDENTS);
    const monitoringEventId = captureIncidentInSentry(provider, service, operation, classification, input.error, input.context);

    const fields = {
        provider, service, operation, dedupeKey, errorKind: classification.errorKind,
        retryable: classification.retryable, httpStatus: classification.httpStatus,
        message: classification.message, monitoringEventId, sampleContext: input.context,
    };

    for (;;) {
        const existing = await incidents.findOne({ dedupeKey, status: 'open' });
        if (existing) {
            const severity = shouldEscalateSeverity(classification, existing.occurrenceCount + 1);
            const escalated = severity === 'down' && existing.severity !== 'down';
            const notify = input.notifyAdmins && (escalated || existing.cooldownUntil <= now);
            const lastSeenAt = existing.lastSeenAt > now ? existing.lastSeenAt : now;
            // Only the writer that claimed this occurrence and cooldown can dispatch the alert.
            const updated = await incidents.findOneAndUpdate(
                { _id: existing._id, status: 'open', occurrenceCount: existing.occurrenceCount },
                {
                    $set: {
                        ...fields, severity, lastSeenAt, updatedAt: lastSeenAt,
                        cooldownUntil: notify ? new Date(+now + cooldownMs) : escalated ? now : existing.cooldownUntil,
                    },
                    $inc: { occurrenceCount: 1 },
                },
                { returnDocument: 'after' },
            );
            if (!updated) continue;
            if (notify) await notifyAdminsAboutIncident(updated);
            return toExternalServiceIncidentResponse(updated);
        }

        // The built-in unique _id index elects one opener, even on installations with
        // the original non-unique dedupe index. A resolved incident keeps its identity.
        const previous = await incidents.findOne({ dedupeKey }, {
            projection: { _id: 1, createdAt: 1, status: 1 }, sort: { createdAt: -1, _id: -1 },
        });
        if (previous?.status === 'open') continue;
        const generation = previous?._id.toHexString() ?? 'first';
        const id = createHash('sha256').update(`${dedupeKey}:${generation}`).digest('hex').slice(0, 24);
        // Keep the generation order deterministic through rapid resolve/reopen cycles.
        const createdAt = previous && previous.createdAt >= now ? new Date(+previous.createdAt + 1) : now;
        const incident: ExternalServiceIncident = {
            ...fields, _id: new ObjectId(id), severity: classification.severity, status: 'open',
            firstSeenAt: now, lastSeenAt: now, occurrenceCount: 1,
            cooldownUntil: input.notifyAdmins ? new Date(+now + cooldownMs) : now,
            createdAt, updatedAt: now,
        };
        try {
            await incidents.insertOne(incident);
        } catch (error) {
            if (error instanceof MongoServerError && error.code === 11000
                && await incidents.findOne({ _id: incident._id, dedupeKey }, { projection: { _id: 1 } })) continue;
            throw error;
        }
        if (input.notifyAdmins) await notifyAdminsAboutIncident(incident);
        return toExternalServiceIncidentResponse(incident);
    }
}

export async function resolveExternalServiceIncident(
    input: ResolveExternalServiceIncidentInput
): Promise<void> {
    const now = new Date();
    const db = await getMongoDb();

    await db.collection<ExternalServiceIncident>(Collections.EXTERNAL_SERVICE_INCIDENTS).updateMany(
        {
            provider: input.provider,
            operation: input.operation,
            status: 'open',
        },
        {
            $set: {
                status: 'resolved',
                resolvedAt: now,
                updatedAt: now,
            },
            $unset: {
                staleAt: '',
            },
        }
    );
}

export async function resolveExternalServiceIncidentById(incidentId: string): Promise<boolean> {
    if (!ObjectId.isValid(incidentId)) {
        return false;
    }

    const now = new Date();
    const db = await getMongoDb();
    const result = await db.collection<ExternalServiceIncident>(Collections.EXTERNAL_SERVICE_INCIDENTS).updateOne(
        {
            _id: new ObjectId(incidentId),
            status: 'open',
        },
        {
            $set: {
                status: 'resolved',
                resolvedAt: now,
                updatedAt: now,
            },
            $unset: {
                staleAt: '',
            },
        }
    );

    return result.modifiedCount > 0;
}

export async function resolveAllOpenExternalServiceIncidents(): Promise<number> {
    const now = new Date();
    const db = await getMongoDb();
    const result = await db.collection<ExternalServiceIncident>(Collections.EXTERNAL_SERVICE_INCIDENTS).updateMany(
        { status: 'open' },
        {
            $set: {
                status: 'resolved',
                resolvedAt: now,
                updatedAt: now,
            },
            $unset: {
                staleAt: '',
            },
        }
    );

    return result.modifiedCount;
}

export async function markStaleExternalServiceIncidents(): Promise<void> {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - STALE_INCIDENT_AFTER_MS);
    const db = await getMongoDb();

    await db.collection<ExternalServiceIncident>(Collections.EXTERNAL_SERVICE_INCIDENTS).updateMany(
        {
            status: 'open',
            lastSeenAt: { $lt: staleBefore },
        },
        {
            $set: {
                status: 'stale',
                staleAt: now,
                updatedAt: now,
            },
        }
    );
}

export async function getOpenExternalServiceIncidents(
    limit: number = 6
): Promise<ExternalServiceIncidentResponse[]> {
    await markStaleExternalServiceIncidents();

    const db = await getMongoDb();
    const incidents = await db
        .collection<ExternalServiceIncident>(Collections.EXTERNAL_SERVICE_INCIDENTS)
        .find({ status: 'open' })
        .sort({ severity: -1, lastSeenAt: -1 })
        .limit(limit)
        .toArray();

    return incidents.map(toExternalServiceIncidentResponse);
}

export async function getOpenExternalServiceIncidentCount(): Promise<number> {
    await markStaleExternalServiceIncidents();

    const db = await getMongoDb();
    return db.collection<ExternalServiceIncident>(Collections.EXTERNAL_SERVICE_INCIDENTS).countDocuments({ status: 'open' });
}

export async function safelyReportExternalServiceIncident(
    input: ReportExternalServiceIncidentInput
): Promise<void> {
    try {
        await reportExternalServiceIncident(input);
    } catch (error) {
        logger.error('[ExternalIncident] Failed to record incident:', error);
    }
}
