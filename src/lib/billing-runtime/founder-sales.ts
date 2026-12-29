import 'server-only';
import { initialBillingSettings } from '@/lib/billing/usage-preferences';
import { createHash, randomUUID } from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import { hasBlockingBillingReview } from '@/lib/billing/financial-review';
import type { GiftedFounderAccount, LocalBillingOffer } from '@/lib/billing/local-account';
import { findPublishedOffer, readOfferPublication } from '@/lib/billing/offer-catalog';
import { PaymentProviderError, type ProviderScope } from '@/lib/billing/providers/contract';
import { countActiveFounderPurchases, hasUnresolvedProviderPurchase } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { billingFence, withBillingLease } from './account-lock';

export const FOUNDER_MODES = ['public', 'invite', 'closed'] as const;
export type FounderMode = typeof FOUNDER_MODES[number];
export class FounderSalesError extends Error {}

type Invitation = {
    id: string;
    subject: string;
    offerVersion: string;
    product: string;
    expiresAt: Date;
    issuedBy: string;
};
type Sales = {
    _id: string;
    mode: FounderMode;
    revision: string;
    updatedBy: string;
    invitations?: Record<string, Invitation>;
};

// Key the small, private invitation list by account ID. A mode change and a redemption
// compete on one document, even on MongoDB deployments without transactions.
const sales = (db: Db) => db.collection<Sales>('billing_founder_sales');
function founderSalesScope(scope: ProviderScope) {
    // Match the offer publication's persistence scope. Rotating credentials or a brand
    // must never silently reopen sales.
    return createHash('sha256').update(JSON.stringify([scope.provider, scope.merchantAccount, scope.environment])).digest('hex');
}

export async function readFounderSales(db: Db, scope: ProviderScope, buyer?: User | null) {
    const _id = founderSalesScope(scope);
    const projection = buyer === undefined ? undefined : { mode: 1, revision: 1,
        ...(buyer ? { [`invitations.${buyer._id.toHexString()}`]: 1 } : {}) };
    const row = await sales(db).findOne({ _id }, { projection });
    if (row && (!FOUNDER_MODES.includes(row.mode) || !row.revision)) {
        throw new PaymentProviderError('preflight_failed', 'Founder availability needs review.');
    }
    // Publishing terms and opening Founder sales are separate admin decisions.
    return row ?? { _id, mode: 'closed' as const, revision: null, invitations: undefined };
}

export async function setFounderMode(db: Db, scope: ProviderScope, expected: string | null, mode: FounderMode, admin: string) {
    const _id = founderSalesScope(scope);
    const fields = { mode, revision: randomUUID(), updatedBy: admin };
    if (expected === null) {
        try { await sales(db).insertOne({ _id, ...fields }); return; }
        catch (error) {
            if (!(error && typeof error === 'object' && 'code' in error && error.code === 11000)) throw error;
        }
    } else {
        const result = await sales(db).updateOne({ _id, revision: expected }, { $set: fields, $unset: { invitations: '' } });
        if (result.matchedCount) return;
    }
    throw new FounderSalesError('Founder availability changed. Reload before saving.');
}

type FounderTerms = Pick<LocalBillingOffer, 'catalogVersion' | 'offer' | 'interval' | 'price'>;
type Publication = Parameters<typeof findPublishedOffer>[0];

export function founderTerms(publication: Publication | null) {
    const offer = publication?.offers.find(row => row.interval === 'lifetime');
    return publication && offer ? findPublishedOffer(publication, offer.planKey, offer.catalogVersion) : null;
}

function eligibleOffer(terms: FounderTerms) {
    return terms.interval === 'lifetime' && terms.price.currency === 'USD' && terms.price.amountMinor === 20_000;
}

export function invitedFor(invite: Invitation | undefined, terms: FounderTerms, now = new Date()) {
    return Boolean(invite && invite.expiresAt instanceof Date && invite.expiresAt > now && eligibleOffer(terms)
        && invite.offerVersion === terms.catalogVersion && invite.product === terms.offer.id);
}

export async function founderSalesReview(db: Db, scope: ProviderScope, publication: Publication | null) {
    const [policy, pending] = await Promise.all([readFounderSales(db, scope), countActiveFounderPurchases(db, scope)]);
    const invites = Object.entries(policy.invitations ?? {});
    const users = invites.length ? await db.collection<User>(Collections.USERS).find({
        _id: { $in: invites.map(([id]) => new ObjectId(id)) },
    }, { projection: { email: 1, authSubject: 1 } }).toArray() : [];
    const accounts = new Map(users.map(user => [user._id.toHexString(), user]));
    const terms = founderTerms(publication);
    return { mode: policy.mode, revision: policy.revision, pending, canInvite: Boolean(terms && eligibleOffer(terms)),
        invitations: invites.map(([account, invite]) => {
            const user = accounts.get(account);
            const email = user?.authSubject === invite.subject ? user.email : null;
            return { account, email, id: invite.id, expiresAt: invite.expiresAt.toISOString(),
                current: Boolean(email && terms && invitedFor(invite, terms)) };
        }) };
}

export async function verifiedFounderIdentity(db: Db, user: User) {
    if (!ObjectId.isValid(user.authSubject)) return false;
    return Boolean(await db.collection('user').findOne({ _id: new ObjectId(user.authSubject),
        email: user.email.trim().toLowerCase(), emailVerified: true }, { projection: { _id: 1 } }));
}

async function verifiedFounderBuyer(db: Db, user: User) {
    if (user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending
        || user.localBilling || user.billingEntitlement?.source !== 'trial' || user.billingRecovery?.purgingAt
        || user.billingRecovery?.purgedAt || hasBlockingBillingReview(user.billingReview)) return false;
    return verifiedFounderIdentity(db, user);
}

async function withVerifiedTrial<T>(db: Db, email: string, work: (user: User, owner: string) => Promise<T>) {
    const identity = await db.collection('user').findOne({ email, emailVerified: true }, { projection: { _id: 1 } });
    if (!identity) throw new FounderSalesError('Use the email address of a verified account.');
    const subject = identity._id.toString();
    return withBillingLease(db, subject, async (user, owner) => {
        if (user.email.trim().toLowerCase() !== email || !await verifiedFounderBuyer(db, user)
            || await hasUnresolvedProviderPurchase(db, subject)) throw new FounderSalesError('Use a verified trial account without a contract or pending checkout.');
        return work(user, owner);
    });
}

export async function inviteFounderBuyer(db: Db, scope: ProviderScope, revision: string, terms: FounderTerms,
    email: string, days: number, admin: string) {
    if (!eligibleOffer(terms) || !Number.isInteger(days) || days < 1 || days > 30) {
        throw new FounderSalesError('Check the published $200 Founder offer and invitation duration.');
    }
    return withVerifiedTrial(db, email, async user => {
        const subject = user.authSubject;
        const account = user._id.toHexString();
        const invite: Invitation = { id: randomUUID(), subject, issuedBy: admin, expiresAt: new Date(Date.now() + days * 86400_000),
            offerVersion: terms.catalogVersion, product: terms.offer.id };
        const result = await sales(db).updateOne({ _id: founderSalesScope(scope), mode: 'invite', revision,
            [`invitations.${account}`]: { $exists: false } }, { $set: { [`invitations.${account}`]: invite } });
        if (!result.matchedCount) throw new FounderSalesError('Reload the page. Remove the previous invitation before inviting this account again.');
        return { account, id: invite.id, expiresAt: invite.expiresAt };
    });
}

/** Access only. Neither a provider purchase nor an authorization exists at this point. */
export async function waiveFounderAccessFee(db: Db, scope: ProviderScope, publicationId: string, email: string, reason: string, admin: string) {
    if (!reason.trim() || reason.length > 500) throw new FounderSalesError('Enter the reason for this waiver.');
    return withVerifiedTrial(db, email, async (user, owner) => {
        const account = user._id.toHexString();
        if (account === admin) throw new FounderSalesError('A different administrator must approve your waiver.');
        const publication = await readOfferPublication(db, scope);
        const offer = founderTerms(publication);
        if (publication?._id !== publicationId || !offer?.lifetimeUsageOffer || !eligibleOffer(offer)
            || offer.allowance.storageBytes || offer.allowance.transcriptionSeconds) {
            throw new FounderSalesError('Verify the $200 Founder offer before granting access.');
        }
        if ((await readFounderSales(db, scope, user)).invitations?.[account]) {
            throw new FounderSalesError('Remove this account’s purchase invitation before granting access.');
        }
        if (user.billingAccount?.postpaidUsage || user.billingAccount?.localUsage || Object.keys(user.uploadReservations ?? {}).length
            || Object.values(user.billingAccount?.includedAudio ?? {}).some(item => !item.releasedAt)) {
            throw new FounderSalesError('Resolve any pending uploads, transcriptions or usage before granting access.');
        }
        const now = new Date();
        const contractId = randomUUID();
        const localBilling: GiftedFounderAccount = {
            version: 1, source: 'lifetime', state: 'active', contractId, activatedAt: now,
            feeWaiver: { approvedBy: admin, approvedAt: now, reason: reason.trim(), amountMinor: 20000, publicationId },
            offer: offer.offer, lifetimeUsageOffer: offer.lifetimeUsageOffer, allowance: offer.allowance, tariffs: offer.tariffs,
            terms: { planKey: offer.planKey, displayName: offer.displayName, catalogVersion: offer.catalogVersion,
                interval: 'lifetime', price: { currency: 'USD', amountMinor: 0 }, postpaid: true },
        };
        const saved = await db.collection<User>(Collections.USERS).updateOne({
            ...billingFence(user, owner), localBilling: { $exists: false }, authSubject: user.authSubject, email: user.email,
            'billingAccount.revision': user.billingAccount?.revision ?? { $exists: false }, teamInvitationPending: { $ne: true },
            billingRecovery: user.billingRecovery ?? { $exists: false }, billingReview: user.billingReview ?? { $exists: false },
            uploadReservations: user.uploadReservations ?? { $exists: false }, storageUsed: user.storageUsed,
        }, { $set: { localBilling, planKey: offer.planKey, storageAllocation: 0, transcriptionAllocation: 0,
            billingEntitlement: { source: 'lifetime', reference: contractId, grantedAt: now }, billingSettings: initialBillingSettings(),
            storagePeakPeriodEnd: null, storagePeakUsed: user.storageUsed, transcriptionUsed: 0, updatedAt: now },
        $unset: { billingRecovery: '' } });
        if (!saved.matchedCount) throw new FounderSalesError('This account changed. Reload and review it before granting access.');
        return { account, contractId, amountWaivedMinor: 20000, reason: reason.trim() };
    });
}

export async function revokeFounderInvitation(db: Db, scope: ProviderScope, revision: string, account: string, id: string) {
    if (!ObjectId.isValid(account)) throw new FounderSalesError('Invalid account.');
    const result = await sales(db).updateOne({ _id: founderSalesScope(scope), revision, mode: 'invite',
        [`invitations.${account}.id`]: id }, { $unset: { [`invitations.${account}`]: '' } });
    if (!result.matchedCount) throw new FounderSalesError('This invitation changed or was already used. Reload the page.');
}

export async function founderAccess(db: Db, scope: ProviderScope, terms: FounderTerms, user?: User | null) {
    const policy = await readFounderSales(db, scope, user ?? null);
    if (policy.mode === 'public') return { mode: policy.mode, revision: policy.revision };
    if (policy.mode !== 'invite' || !user) return null;
    const invite = policy.invitations?.[user._id.toHexString()];
    if (!invite || invite.subject !== user.authSubject || !invitedFor(invite, terms) || !await verifiedFounderBuyer(db, user)) return null;
    return { mode: policy.mode, revision: policy.revision, invitationId: invite.id };
}

/** Called only for a newly inserted purchase. Retries use the single existing checkout. */
export async function claimFounderAccess(db: Db, scope: ProviderScope, user: User,
    access: NonNullable<Awaited<ReturnType<typeof founderAccess>>>) {
    const changed = () => new PaymentProviderError('preflight_failed', 'Founder availability changed before checkout. Reload the available plans.');
    if (access.mode === 'public') {
        const current = await readFounderSales(db, scope, null);
        if (current.mode !== 'public' || current.revision !== access.revision) throw changed();
        return;
    }
    const account = user._id.toHexString();
    if (!access.revision || !access.invitationId) throw changed();
    const result = await sales(db).updateOne({ _id: founderSalesScope(scope), mode: 'invite', revision: access.revision,
        [`invitations.${account}.id`]: access.invitationId, [`invitations.${account}.subject`]: user.authSubject,
        [`invitations.${account}.expiresAt`]: { $gt: new Date() } },
    { $unset: { [`invitations.${account}`]: '' } });
    if (!result.matchedCount) throw changed();
}
