'use server';

import { withTeamAccessLock } from '@/lib/team-policy';
import { AdminPlanFields, AdminPlanSchema, validationFailure } from '@/lib/admin-validation';
import { logAdminAction } from '@/app/actions/audit-log';
import { CreatePlanInput, Plan, PlanResponse, UpdatePlanInput } from '@/lib/db/types';
import { parseObjectId, requireCurrentAdmin } from '@/lib/admin-auth';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { ObjectId } from 'mongodb';
import { revalidatePath } from 'next/cache';
import { assertPlanDeletionPreservesOnboarding, assertPlanUpdatePreservesOnboarding } from '@/lib/db/default-plan-protection';
import { getRequiredSystemSettings } from '@/lib/db/users';
import { isFreeTrialPlanKey } from '@/lib/plans';

function mapPlan(plan: Plan, isDefault: boolean): PlanResponse {
    return {
        id: plan._id.toString(),
        key: plan.key,
        name: plan.name,
        description: plan.description,
        price: plan.price,
        currency: plan.currency,
        interval: isFreeTrialPlanKey(plan.key) ? 'trial' : plan.interval,
        limits: plan.limits,
        features: plan.features,
        isDefault,
        isActive: plan.isActive,
        createdAt: plan.createdAt.toISOString(),
        updatedAt: plan.updatedAt.toISOString(),
    };
}

function revalidatePlansPage() {
    revalidatePath('/admin/plans');
}

export async function getPlans() {
    await requireCurrentAdmin();

    const db = await getMongoDb();
    const [plans, settings] = await Promise.all([
        db.collection<Plan>(Collections.PLANS).find({}).sort({ price: 1 }).toArray(),
        getRequiredSystemSettings(),
    ]);
    return plans.map(plan => mapPlan(plan, settings.defaultPlanId.equals(plan._id)));
}

export async function createPlan(data: CreatePlanInput) {
    const admin = await requireCurrentAdmin();
    const validation = AdminPlanSchema.safeParse(data);
    if (!validation.success) return validationFailure(validation.error);

    const db = await getMongoDb();

    const now = new Date();
    const newPlan: Plan = {
        _id: new ObjectId(),
        ...validation.data,
        createdAt: now,
        updatedAt: now,
    };

    const result = await db.collection(Collections.PLANS).insertOne(newPlan);

    await logAdminAction(
        admin._id.toString(),
        'PLAN_CREATE',
        { planKey: newPlan.key, planName: newPlan.name, planData: data },
        result.insertedId.toString(),
        'PLAN'
    );

    revalidatePlansPage();
    return mapPlan(newPlan, false);
}

export async function updatePlan(id: string, data: UpdatePlanInput) {
    const admin = await requireCurrentAdmin();
    const validation = AdminPlanFields.partial().safeParse(data);
    if (!validation.success) return validationFailure(validation.error);

    const db = await getMongoDb();
    const planObjectId = parseObjectId(id, 'planId');
    const failure = await withTeamAccessLock(async () => {
        const plans = db.collection<Plan>(Collections.PLANS);
        const existing = await plans.findOne({ _id: planObjectId });
        if (!existing) throw new Error('Plan not found.');
        const next = { ...existing, ...validation.data, updatedAt: new Date() };
        if (next.key !== existing.key) throw new Error('Plan keys cannot change. Edit the plan name instead.');
        const complete = AdminPlanSchema.safeParse(next);
        if (!complete.success) return validationFailure(complete.error);
        await assertPlanUpdatePreservesOnboarding(db, next);
        await plans.updateOne({ _id: planObjectId }, { $set: { ...validation.data, updatedAt: next.updatedAt } });
    }, db);
    if (failure) return failure;

    await logAdminAction(admin._id.toString(), 'PLAN_UPDATE', { planId: id, updates: data }, id, 'PLAN');

    revalidatePlansPage();
}

export async function deletePlan(id: string) {
    const admin = await requireCurrentAdmin();

    const db = await getMongoDb();
    const planObjectId = parseObjectId(id, 'planId');

    const plan = await withTeamAccessLock(async () => {
        const plans = db.collection<Plan>(Collections.PLANS);
        const existing = await plans.findOne({ _id: planObjectId });
        if (!existing) throw new Error('Plan not found.');
        await assertPlanDeletionPreservesOnboarding(db, existing);
        await plans.updateOne({ _id: planObjectId }, { $set: { isActive: false, updatedAt: new Date() } });
        return existing;
    }, db);

    await logAdminAction(
        admin._id.toString(),
        'PLAN_DELETE',
        { planKey: plan?.key, planName: plan?.name, planId: id },
        id,
        'PLAN'
    );

    revalidatePlansPage();
}
