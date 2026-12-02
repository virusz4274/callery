import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { MongoServerError, ObjectId, type Db } from 'mongodb';
import type { Notification, User } from '@/lib/db/types';
import { getEmailService, sendNotificationEmail } from '@/lib/email';
import { env } from '@/lib/env';
import { Collections } from '@/lib/mongodb';
import { localUsageNoticeLeadMs, nextLocalUsageBoundary } from '@/lib/billing/local-usage';
import { sameExternalReference, type LocalBillingAccount, type LocalBillingOffer, type LocalUsageTariffRollout } from '@/lib/billing/local-account';
import { findPublishedOffer, readOfferPublication } from '@/lib/billing/offer-catalog';
import type { ProviderScope } from '@/lib/billing/providers/contract';
import { sameUsageTariffRate, type UsageTariffPair } from '@/lib/billing/usage-tariff';
import { billingFence, withBillingLease } from './account-lock';

const CAMPAIGNS = 'billing_local_tariff_campaigns';
const NOTICES = 'billing_local_tariff_notices';
const retryMs = 15 * 60_000;
const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const isAlreadySaved = (error: unknown) => error instanceof MongoServerError && error.code === 11000;

interface Campaign {
    _id: string;
    scope: ProviderScope;
    publicationId: string;
    requestedAt: Date;
    requestedBy: string;
    targets: LocalBillingOffer[];
    cursor?: ObjectId;
    discoveredAt?: Date;
}

interface Notice {
    _id: string;
    subject: string;
    contractId: string;
    sourceOfferVersion: string;
    target: LocalBillingOffer;
    state: 'pending' | 'scheduled' | 'obsolete';
    nextCheckAt: Date;
    claim?: string;
    earliestBoundary?: Date;
    inAppNotifiedAt?: Date;
    emailAcceptedAt?: Date;
    emailRecipient?: string;
    effectiveAt?: Date;
}

function sameBase(account: LocalBillingAccount, target: LocalBillingOffer) {
    return !account.terms.usageMeters && !target.usageMeters && !account.terms.postpaid && !target.postpaid
        && account.terms.planKey === target.planKey && account.terms.interval === target.interval
        && account.terms.price.amountMinor === target.price.amountMinor && account.terms.price.currency === target.price.currency
        && account.allowance.storageBytes === target.allowance.storageBytes && account.allowance.transcriptionSeconds === target.allowance.transcriptionSeconds
        && sameExternalReference(account.offer, target.offer);
}

function sameRates(from: UsageTariffPair, to: UsageTariffPair) {
    return sameUsageTariffRate(from.storage, to.storage) && sameUsageTariffRate(from.transcription, to.transcription);
}

/** A publication only changes offers for new customers. Existing accounts require explicit rollout approval. */
export async function scheduleLocalUsageTariffRollout(db: Db, scope: ProviderScope, publicationId: string, requestedBy: string, now = new Date()) {
    const publication = await readOfferPublication(db, scope);
    if (!publication || publication._id !== publicationId) throw new Error('Review the current published catalog before scheduling a tariff change.');
    const id = hash(['local-tariff-rollout-v1', scope.provider, scope.merchantAccount, scope.environment, publicationId]);
    const requested: Omit<Campaign, '_id'> = { scope, publicationId, requestedAt: now, requestedBy,
        targets: publication.offers.map(offer => findPublishedOffer(publication, offer.planKey, offer.catalogVersion)) };
    try { await db.collection<Campaign>(CAMPAIGNS).updateOne({ _id: id }, { $setOnInsert: requested }, { upsert: true }); }
    catch (error) { if (!isAlreadySaved(error)) throw error; }
    return id;
}

async function discoverNotices(db: Db, limit: number, now: Date) {
    const campaigns = db.collection<Campaign>(CAMPAIGNS);
    const campaign = await campaigns.findOne({ discoveredAt: { $exists: false } }, { sort: { requestedAt: 1 } });
    if (!campaign) return 0;
    const { scope, cursor } = campaign;
    const users = await db.collection<User>(Collections.USERS).find({
        ...(cursor ? { _id: { $gt: cursor } } : {}), 'localBilling.state': 'active', 'localBilling.activatedAt': { $lte: campaign.requestedAt },
        'localBilling.customer.provider': scope.provider, 'localBilling.customer.merchantAccount': scope.merchantAccount,
        'localBilling.customer.environment': scope.environment, disabled: { $ne: true }, 'softDelete.isDeleted': { $ne: true },
    }).sort({ _id: 1 }).limit(limit).toArray();
    const notices = db.collection<Notice>(NOTICES);
    let added = 0;
    for (const user of users) {
        const account = user.localBilling!;
        const target = campaign.targets.find(offer => sameBase(account, offer));
        if (!target || sameRates(account.tariffs, target.tariffs) && account.usageTariffRollout?.state !== 'scheduled') continue;
        const id = hash([campaign._id, user.authSubject, account.contractId, account.terms.catalogVersion]);
        try {
            const written = await notices.updateOne({ _id: id }, { $setOnInsert: {
                subject: user.authSubject, contractId: account.contractId, sourceOfferVersion: account.terms.catalogVersion,
                target, state: 'pending', nextCheckAt: now,
            } }, { upsert: true });
            added += written.upsertedCount;
        } catch (error) { if (!isAlreadySaved(error)) throw error; }
    }
    await campaigns.updateOne({ _id: campaign._id, cursor: cursor ?? { $exists: false }, discoveredAt: { $exists: false } }, {
        $set: users.length < limit ? { discoveredAt: now } : { cursor: users.at(-1)!._id },
    });
    return added;
}

class NoticeWorkLost extends Error {}
function localMatch(user: User, notice: Notice) {
    const account = user.localBilling;
    return !user.disabled && !user.softDelete?.isDeleted && !user.teamInvitationPending && account?.contractId === notice.contractId
        && account.terms.catalogVersion === notice.sourceOfferVersion && sameBase(account, notice.target) ? account : undefined;
}

async function claimAccountNotice(db: Db, notice: Notice) {
    if (!await db.collection<User>(Collections.USERS).findOne({ authSubject: notice.subject }, { projection: { _id: 1 } })) return { state: 'obsolete' } as const;
    return withBillingLease(db, notice.subject, async (user, owner) => {
        const account = localMatch(user, notice);
        if (!account || account.state === 'ended') return { state: 'obsolete' } as const;
        const rollout = account.usageTariffRollout;
        if (rollout?.id === notice._id && rollout.state !== 'notifying') return { state: 'scheduled', effectiveAt: rollout.effectiveAt } as const;
        if (account.state !== 'active' || account.planChange && ['submitting', 'scheduled', 'canceling', 'needs_review'].includes(account.planChange.state)
            || (rollout && rollout.id !== notice._id && rollout.state !== 'applied')) return { state: 'waiting' } as const;
        if (sameRates(account.tariffs, notice.target.tariffs)) return { state: 'obsolete' } as const;
        if (!rollout || rollout.id !== notice._id) {
            const next: LocalUsageTariffRollout = { id: notice._id, state: 'notifying', sourceOfferVersion: notice.sourceOfferVersion, tariffs: notice.target.tariffs };
            const saved = await db.collection<User>(Collections.USERS).updateOne({ ...billingFence(user, owner), localBilling: account },
                { $set: { 'localBilling.usageTariffRollout': next } });
            if (!saved.matchedCount) throw new NoticeWorkLost();
        }
        return { state: 'notifying', user, account } as const;
    });
}

function noticeText(previous: UsageTariffPair, next: UsageTariffPair, boundary: Date) {
    return `Your current plan's usage prices are changing at a monthly usage boundary on or after ${boundary.toISOString().slice(0, 10)} UTC. `
        + `Transcription changes from ${previous.transcription.unitAmountDecimal} to ${next.transcription.unitAmountDecimal} USD cents per weighted 15-second block. `
        + `Storage changes from ${previous.storage.unitAmountDecimal} to ${next.storage.unitAmountDecimal} USD cents per milliGiB of monthly peak. `
        + 'Your base price, included allowances and wallet balance stay the same. Accepted work keeps its original rate.';
}

async function deliverNotice(db: Db, notice: Notice, options: Required<RolloutDependencies>) {
    const notices = db.collection<Notice>(NOTICES);
    const filter = { _id: notice._id, claim: notice.claim };
    async function save(patch: Partial<Notice>) {
        if (!(await notices.updateOne(filter, { $set: patch })).matchedCount) throw new NoticeWorkLost();
        Object.assign(notice, patch);
    }
    const claimed = await claimAccountNotice(db, notice);
    if (claimed.state === 'waiting') return claimed.state;
    if (claimed.state !== 'notifying') {
        await save({ state: claimed.state, ...(claimed.state === 'scheduled' ? { effectiveAt: claimed.effectiveAt } : {}) });
        return claimed.state;
    }
    const { user, account } = claimed;
    if (!notice.earliestBoundary) await save({ earliestBoundary: nextLocalUsageBoundary(account, new Date(options.now().getTime() + localUsageNoticeLeadMs)) });
    const message = noticeText(account.tariffs, notice.target.tariffs, notice.earliestBoundary!);
    const link = '/settings?tab=billing';
    const title = 'Upcoming usage-price change';
    if (!notice.inAppNotifiedAt) {
        const notificationId = new ObjectId(notice._id.slice(0, 24));
        await db.collection<Notification>(Collections.NOTIFICATIONS).updateOne({ _id: notificationId }, { $setOnInsert: {
            userId: user._id, type: 'info', title, message, link, isRead: false, createdAt: options.now(),
        } }, { upsert: true });
        await save({ inAppNotifiedAt: options.now() });
    }
    const emailRecipient = hash([user.email]);
    if (!notice.emailAcceptedAt || notice.emailRecipient !== emailRecipient) {
        const safe = message.replace(/[&<>]/g, value => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[value]!);
        const html = `<p>${safe}</p><p><a href="${new URL(link, env.NEXT_PUBLIC_APP_URL).href}">Review billing settings</a></p>`;
        if (!user.email || !await options.sendEmail({ to: user.email, subject: title, html })) return 'waiting';
        await save({ emailAcceptedAt: options.now(), emailRecipient });
    }
    const scheduled = await withBillingLease(db, notice.subject, async (latest, owner) => {
        const current = localMatch(latest, notice), pending = current?.usageTariffRollout;
        if (!current || current.state !== 'active' || pending?.id !== notice._id || pending.state !== 'notifying'
            || hash([latest.email]) !== emailRecipient) return;
        const noticedAt = new Date(Math.max(notice.inAppNotifiedAt!.getTime(), notice.emailAcceptedAt!.getTime()));
        const effectiveAt = nextLocalUsageBoundary(current, new Date(Math.max(
            noticedAt.getTime() + localUsageNoticeLeadMs, notice.earliestBoundary!.getTime(), options.now().getTime(),
        )));
        const rollout: LocalUsageTariffRollout = { ...pending, state: 'scheduled', noticedAt, effectiveAt };
        const saved = await db.collection<User>(Collections.USERS).updateOne({ ...billingFence(latest, owner), localBilling: current, email: latest.email },
            { $set: { 'localBilling.usageTariffRollout': rollout } });
        if (!saved.matchedCount) throw new NoticeWorkLost();
        return effectiveAt;
    });
    if (!scheduled) return 'waiting';
    await save({ state: 'scheduled', effectiveAt: scheduled });
    return 'scheduled';
}

interface RolloutDependencies { now?: () => Date; sendEmail?: typeof sendNotificationEmail }

export async function processLocalUsageTariffRollouts(db: Db, limit = 20, dependencies: RolloutDependencies = {}) {
    const now = dependencies.now ?? (() => new Date());
    const sendEmail = dependencies.sendEmail ?? (async input => {
        const service = getEmailService();
        return service ? sendNotificationEmail(input, service) : false;
    });
    const started = now();
    const result = { discovered: await discoverNotices(db, limit, started), scheduled: 0, waiting: 0, failed: 0 };
    const notices = db.collection<Notice>(NOTICES);
    const due = await notices.find({ state: 'pending', nextCheckAt: { $lte: started } }).sort({ nextCheckAt: 1 }).limit(limit).toArray();
    for (const candidate of due) {
        const claim = randomUUID(), observed = now();
        const row = await notices.findOneAndUpdate({ _id: candidate._id, state: 'pending', nextCheckAt: candidate.nextCheckAt }, {
            $set: { claim, nextCheckAt: new Date(observed.getTime() + retryMs) },
        }, { returnDocument: 'after' });
        if (!row) continue;
        try {
            const state = await deliverNotice(db, row, { now, sendEmail });
            if (state === 'scheduled' || state === 'waiting') result[state]++;
        } catch { result.failed++; }
    }
    return result;
}
