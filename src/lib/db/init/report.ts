import { isDeepStrictEqual } from 'node:util';
import { ObjectId, type Db } from 'mongodb';
import type { Plan, SystemSettings } from '../types';
import { INSTALLATION_PLANS } from '@/lib/installation-defaults';
import { PLAN_KEYS } from '@/lib/plans';
import { readOfferPublication } from '@/lib/billing/offer-catalog';
import { getDodoCatalogScope } from '@/lib/billing-runtime/dodo-settings';
import { assertValidDefaultPlan } from '../default-plan';
import { inspectInitializationIndexes } from './indexes';
import type { SeedCollections } from './seed';
import { INITIAL_SYSTEM_SETTINGS_ID } from '../system-settings-singleton';

export interface InitializationReport {
    mode: 'self-hosted' | 'managed';
    plans: {
        create: string[];
        pricingToInsert: Pick<Plan, 'key' | 'price' | 'currency' | 'interval' | 'limits' | 'tariff' | 'storagePacks'>[];
        preserve: string[];
        differences: { key: string; fields: string[] }[];
    };
    settings: 'create' | 'preserve' | 'conflict';
    indexes: Awaited<ReturnType<typeof inspectInitializationIndexes>>;
    catalog: 'disabled' | 'not-configured' | 'published' | 'invalid';
    warnings: string[];
    errors: string[];
}

/** Read local initialization state without creating records or contacting a provider. */
export async function inspectInitialization(db: Db, collections: Parameters<typeof inspectInitializationIndexes>[1] & SeedCollections, managed: boolean): Promise<InitializationReport> {
    const report: InitializationReport = { mode: managed ? 'managed' : 'self-hosted',
        plans: { create: [], pricingToInsert: [], preserve: [], differences: [] }, settings: 'create',
        indexes: await inspectInitializationIndexes(db, collections), catalog: managed ? 'not-configured' : 'disabled', warnings: [], errors: [] };
    const rows = await db.collection<Plan>(collections.PLANS).find({}).toArray();
    const duplicateKeys = [...new Set(rows.filter((row, index) => rows.findIndex(other => other.key === row.key) !== index).map(row => row.key))];
    if (duplicateKeys.length) report.errors.push(`Duplicate plan keys require explicit repair: ${duplicateKeys.join(', ')}.`);
    const names = new Map<string, string>();
    for (const row of rows) {
        if (names.has(row.name) && names.get(row.name) !== row.key) report.errors.push('Duplicate plan names conflict with the required unique index.');
        names.set(row.name, row.key);
    }
    for (const expected of INSTALLATION_PLANS) {
        const current = rows.find(row => row.key === expected.key);
        if (!current) {
            report.plans.create.push(expected.key);
            if (expected.tariff) {
                const { key, price, currency, interval, limits, tariff, storagePacks } = expected;
                report.plans.pricingToInsert.push(structuredClone({ key, price, currency, interval, limits, tariff,
                    ...(storagePacks ? { storagePacks } : {}) }));
            }
            if (rows.some(row => row.name === expected.name)) report.errors.push(`The missing ${expected.key} template name belongs to another plan. Resolve that conflict explicitly.`);
            continue;
        }
        report.plans.preserve.push(expected.key);
        // Also report paid terms on a template that should have none.
        const compared = new Set(Object.keys(expected) as (keyof typeof expected)[]);
        compared.add('tariff');
        compared.add('storagePacks');
        const fields = [...compared].filter(key => !isDeepStrictEqual(current[key], expected[key]));
        if (fields.length) report.plans.differences.push({ key: expected.key, fields });
    }
    const settings = await db.collection<SystemSettings>(collections.SYSTEM_SETTINGS).find({}).limit(2).toArray();
    if (settings.length > 1 || settings.some(row => !INITIAL_SYSTEM_SETTINGS_ID.equals(row._id))) {
        report.settings = 'conflict'; report.errors.push('Unexpected system settings documents conflict with the required singleton.');
    } else if (settings.length === 1) {
        report.settings = 'preserve';
        if (!(settings[0].defaultPlanId instanceof ObjectId)) report.errors.push('System settings require a valid ObjectId onboarding default.');
        else {
            const defaultPlan = rows.find(row => row._id instanceof ObjectId && row._id.equals(settings[0].defaultPlanId)) || null;
            try { assertValidDefaultPlan(defaultPlan, managed); }
            catch (error) { report.errors.push(error instanceof Error ? error.message : 'Invalid onboarding default.'); }
        }
    } else {
        const trial = rows.find(row => row.key === PLAN_KEYS.FREE_TRIAL);
        if (trial) {
            try { assertValidDefaultPlan(trial, managed); }
            catch (error) { report.errors.push(error instanceof Error ? error.message : 'Invalid onboarding default.'); }
        }
    }
    for (const conflict of report.indexes.conflicts) report.errors.push(`${conflict.collection}.${conflict.name}: ${conflict.message}`);
    if (report.plans.differences.length) report.warnings.push('Existing plans differ from installation templates and will be preserved. Published offers are checked separately.');
    if (managed) {
        const scope = getDodoCatalogScope();
        try {
            const publication = scope && await readOfferPublication(db, scope);
            if (publication) report.catalog = 'published';
            else report.warnings.push('Configure the intended Dodo Payments environment and publish its verified offers before opening checkout.');
        } catch (error) {
            report.catalog = 'invalid';
            report.errors.push(error instanceof Error ? error.message : 'The published Dodo Payments catalog requires review.');
        }
        report.warnings.push('This initialization report checks the saved Dodo Payments catalog. Verify checkout, webhook delivery and recovery on the deployed app.');
    }
    return report;
}
