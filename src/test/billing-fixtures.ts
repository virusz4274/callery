import { MongoServerError, ObjectId, type Db } from 'mongodb';
import type { Plan, User } from '@/lib/db/types';
import type { PurchasedBillingAccount } from '@/lib/billing/local-account';
import { externalReference } from '@/lib/billing/providers/contract';
import type { UsagePricingTier } from '@/lib/billing/catalog';
import { createUsageTariffSnapshot, type UsageTariffPair } from '@/lib/billing/usage-tariff';
import { getBillingAccount } from '@/lib/billing-runtime/account-ledger';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';
import { localUsageWindow } from '@/lib/billing/local-usage';

type Row = Record<string, unknown>;
export function clone<T>(value: T): T {
    if (value instanceof Date) return new Date(value) as T;
    if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as T;
    if (Array.isArray(value)) return value.map(clone) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clone(item)])) as T;
    return value;
}
function get(row: unknown, key: string): unknown { return key.split('.').reduce<unknown>((value, part) => value && typeof value === 'object' ? (value as Row)[part] : undefined, row); }
function eq(a: unknown, b: unknown): boolean {
    if (a instanceof Date || b instanceof Date) return Number(a) === Number(b);
    if (a instanceof ObjectId && b instanceof ObjectId) return a.equals(b);
    if (a && b && typeof a === 'object' && typeof b === 'object') return JSON.stringify(a) === JSON.stringify(b);
    return a === b;
}
function matches(row: Row, filter: Row): boolean {
    return Object.entries(filter).every(([field, expected]) => {
        if (field === '$or') return (expected as Row[]).some(branch => matches(row, branch));
        if (field === '$and') return (expected as Row[]).every(branch => matches(row, branch));
        if (field === '$expr') return expression(expected, row) === true;
        const actual = get(row, field);
        if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof ObjectId)) {
            if (Object.keys(expected).every(key => !key.startsWith('$'))) return eq(actual, expected);
            return Object.entries(expected).every(([operator, operand]) => {
                if (operator === '$exists') return (actual !== undefined) === operand;
                if (operator === '$type' && operand === 'string') return typeof actual === 'string';
                if (operator === '$gt') return actual !== undefined && Number(actual) > Number(operand);
                if (operator === '$gte') return actual !== undefined && Number(actual) >= Number(operand);
                if (operator === '$lt') return actual !== undefined && Number(actual) < Number(operand);
                if (operator === '$lte') return actual !== undefined && Number(actual) <= Number(operand);
                if (operator === '$ne') return !eq(actual, operand);
                if (operator === '$in') return (operand as unknown[]).some(value => eq(actual, value));
                if (operator === '$nin') return !(operand as unknown[]).some(value => eq(actual, value));
                if (operator === '$not') return !matches({ value: actual }, { value: operand });
                throw new Error(`Unsupported test operator ${operator}`);
            });
        }
        return eq(actual, expected);
    });
}
function write(row: Row, key: string, value: unknown, unset = false) {
    const parts = key.split('.');
    let target = row;
    for (const part of parts.slice(0, -1)) target = (target[part] ||= {}) as Row;
    if (unset) delete target[parts.at(-1)!]; else target[parts.at(-1)!] = clone(value);
}
function expression(value: unknown, row: Row): unknown {
    if (value === '$$NOW') return new Date();
    if (typeof value === 'string' && value.startsWith('$')) return get(row, value.slice(1));
    if (value && typeof value === 'object' && '$literal' in value) return (value as Row).$literal;
    if (value && typeof value === 'object' && '$gt' in value) {
        const [left, right] = (value as Row).$gt as unknown[];
        return Number(expression(left, row)) > Number(expression(right, row));
    }
    if (value && typeof value === 'object' && '$ifNull' in value) {
        const items = (value as Row).$ifNull as unknown[];
        return expression(items[0], row) ?? expression(items[1], row);
    }
    return value;
}
function patch(row: Row, update: Row | Row[]) {
    if (Array.isArray(update)) {
        for (const stage of update) {
            const values = Object.fromEntries(Object.entries(stage.$set as Row || {}).map(([key, value]) => [key, expression(value, row)]));
            for (const [key, value] of Object.entries(values)) write(row, key, value);
            for (const key of stage.$unset as string[] || []) write(row, key, undefined, true);
        }
        return;
    }
    for (const [key, value] of Object.entries(update.$set as Row || {})) write(row, key, value);
    for (const key of Object.keys(update.$unset as Row || {})) write(row, key, undefined, true);
    for (const [key, value] of Object.entries(update.$inc as Row || {})) write(row, key, Number(get(row, key) || 0) + Number(value));
    for (const [key, value] of Object.entries(update.$addToSet as Row || {})) {
        const old = (get(row, key) || []) as unknown[];
        if (!old.some(item => eq(item, value))) write(row, key, [...old, value]);
    }
    for (const [key, value] of Object.entries(update.$pull as Row || {})) write(row, key, ((get(row, key) || []) as unknown[]).filter(item => !eq(item, value)));
}
class Rows {
    values: Row[] = [];
    async findOne(filter: Row = {}) { return clone(this.values.find(row => matches(row, filter)) || null); }
    async insertOne(row: Row) {
        if (this.values.some(value => eq(value._id, row._id))) throw new MongoServerError({ code: 11000, message: 'duplicate' });
        this.values.push(clone(row)); return { insertedId: row._id };
    }
    async findOneAndUpdate(filter: Row, update: Row | Row[], options: { returnDocument?: string } = {}) {
        const row = this.values.find(value => matches(value, filter));
        if (!row) return null;
        const old = clone(row); patch(row, update); return clone(options.returnDocument === 'after' ? row : old);
    }
    async countDocuments(filter: Row = {}) { return this.values.filter(value => matches(value, filter)).length; }
    async updateOne(filter: Row, update: Row | Row[], options: { upsert?: boolean } = {}) {
        let row = this.values.find(value => matches(value, filter));
        if (!row && options.upsert) { row = { ...clone(filter), ...clone((!Array.isArray(update) && update.$setOnInsert as Row) || {}) }; this.values.push(row); }
        if (!row) return { matchedCount: 0, modifiedCount: 0 };
        patch(row, update); return { matchedCount: 1, modifiedCount: 1 };
    }
    find(filter: Row = {}) {
        let rows = this.values.filter(row => matches(row, filter));
        const cursor = { sort: (_sort: Row) => cursor, limit: (limit: number) => { rows = rows.slice(0, limit); return cursor; },
            toArray: async () => clone(rows), async *[Symbol.asyncIterator]() { for (const row of rows) yield clone(row); } };
        return cursor;
    }
}
export class MemoryBillingDatabase {
    tables = new Map<string, Rows>();
    collection(name: string) { let value = this.tables.get(name); if (!value) { value = new Rows(); this.tables.set(name, value); } return value; }
    asDb() { return this as unknown as Db; }
    user() { return this.collection('users').values[0] as unknown as User; }
}
const joinedAt = new Date('2026-01-01T00:00:00.000Z');

export function userFixture(overrides: Partial<User> = {}): User {
    return {
        _id: new ObjectId(), authSubject: 'owner', email: 'owner@example.test', firstName: 'A', lastName: 'User',
        name: 'A User', phoneNumber: '', createdAt: joinedAt, updatedAt: joinedAt, role: 'user', planKey: 'free-trial',
        timezone: 'UTC', notificationSettings: { activityDigest: 'off' }, transcriptionSettings: { autoTranscribe: false },
        storageSettings: { deletionPolicy: 'never' }, storageUsed: 100, storagePeakUsed: 100, transcriptionUsed: 60,
        storageAllocation: 1000, transcriptionAllocation: 1000, totalContacts: 0, totalDuration: 0, totalRecordings: 0,
        billingSettings: { usage: { transcription: false, storage: false, monthlyLimitMinor: 0 } }, billingEntitlement: { source: 'trial', grantedAt: joinedAt },
        trialEndsAt: new Date('2099-01-01T00:00:00.000Z'), googleSync: { status: 'not_connected' },
        ...overrides,
    };
}

export function fixtureUsageTariffs(tier: UsagePricingTier = 'recurring', catalogVersion = 'test-offer',
    rates: Partial<Record<'storage' | 'transcription', string>> = {}): UsageTariffPair {
    return {
        storage: createUsageTariffSnapshot({ catalogVersion, usageTier: tier, kind: 'storage', currency: 'usd',
            quantityUnit: 'milliGiB', unitAmountDecimal: rates.storage ?? '0.02', minimumChargeMicros: 0 }),
        transcription: createUsageTariffSnapshot({ catalogVersion, usageTier: tier, kind: 'transcription', currency: 'usd',
            quantityUnit: 'weighted_15s_block', unitAmountDecimal: rates.transcription ?? '0.25', minimumChargeMicros: 0 }),
    };
}

export function contractFixture(overrides: Partial<PurchasedBillingAccount> = {}): PurchasedBillingAccount {
    const scope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
    const customer = externalReference(scope, 'customer', 'test-customer');
    const payment = externalReference(scope, 'payment', 'test-payment');
    return {
        version: 1, contractId: 'test-contract', source: 'subscription', state: 'active', customer,
        offer: externalReference(scope, 'offer', 'test-product'), initialPayment: payment,
        terms: { planKey: 'pro', catalogVersion: 'test-offer', price: { currency: 'USD', amountMinor: 1000 }, interval: 'month', postpaid: true },
        paidThrough: { start: joinedAt, end: new Date('2099-01-01T00:00:00.000Z'), payment },
        activatedAt: joinedAt, allowance: { storageBytes: 100, transcriptionSeconds: 100 },
        tariffs: fixtureUsageTariffs(), ...overrides,
    };
}

export function planFixture(overrides: Partial<Plan> = {}): Plan {
    const lifetime = overrides.interval === 'lifetime';
    return {
        _id: new ObjectId(), key: 'standard', name: 'Standard', interval: 'monthly', price: lifetime ? 250 : 10,
        currency: 'usd', isActive: true, features: [], createdAt: joinedAt, updatedAt: joinedAt,
        limits: lifetime ? { storage: 0, transcription: 0 } : { storage: 2000, transcription: 2000 }, ...overrides,
    };
}

export function postpaidLedgerFixture(contract: PurchasedBillingAccount, at = new Date()) {
    const account = getBillingAccount({});
    const cycle = localUsageWindow(contract, at)!;
    const authorization = externalReference(contract.customer, 'authorization', 'test-authorization');
    const usagePlan = contract.terms.planKey;
    if (usagePlan !== 'standard' && usagePlan !== 'pro' && usagePlan !== 'lifetime') throw new Error('Invalid paid fixture plan');
    account.postpaidUsage = createPostpaidUsage({ usagePlan,
        contractId: contract.contractId, customer: contract.customer, offer: contract.offer,
        authorization, purchaseOperationId: contract.contractId, baseMinor: contract.source === 'lifetime' ? 0 : contract.terms.price.amountMinor, cycle });
    return account;
}

export const testProductIds = {
    standard: 'test-standard-product', pro: 'test-pro-product',
    lifetime: 'test-lifetime-product', lifetimeUsage: 'test-usage-product',
} as const;
