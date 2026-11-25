import { parseObjectId, requireCurrentAdmin } from '@/lib/admin-auth';
import { Collections, getMongoDb } from '@/lib/mongodb';
import type { User } from '@/lib/db/types';
import { buildUserSearchQuery, serializeUser } from './shared';
import { getPlanNameMap } from '@/lib/db/users';
import { logger } from '@/lib/logger';
import { billingEnabled } from '@/lib/config';
import type { BillingHistoryResponse } from '@/lib/billing/public-types';
import { listCustomerPaymentHistory } from '@/lib/billing-runtime/customer-history';
import { resolveSettlementAdapter } from '@/lib/billing-runtime/provider-resolver';

export async function getUsersQuery(page: number = 1, limit: number = 10, search?: string) {
    await requireCurrentAdmin();

    const db = await getMongoDb();
    const skip = (page - 1) * limit;
    const query = buildUserSearchQuery(search);

    const totalUsers = await db.collection(Collections.USERS).countDocuments(query);
    const users = await db
        .collection<User>(Collections.USERS)
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .toArray();
    const planNameMap = await getPlanNameMap(users.map((user) => user.planKey));

    return {
        users: users.map((user) => serializeUser(user, planNameMap.get(user.planKey))),
        total: totalUsers,
        page,
        limit,
        totalPages: Math.ceil(totalUsers / limit),
    };
}

export async function getUserByIdQuery(userId: string) {
    await requireCurrentAdmin();

    const db = await getMongoDb();

    try {
        const user = await db.collection<User>(Collections.USERS).findOne({
            _id: parseObjectId(userId, 'userId'),
        });

        if (!user) {
            return null;
        }

        const planNameMap = await getPlanNameMap([user.planKey]);
        return serializeUser(user, planNameMap.get(user.planKey));
    } catch (error) {
        logger.error('Error fetching user:', error);
        return null;
    }
}

export async function getUserPaymentsQuery(userId: string): Promise<BillingHistoryResponse> {
    await requireCurrentAdmin();
    if (!billingEnabled()) return { invoices: [] };

    const db = await getMongoDb();
    const user = await db.collection<User>(Collections.USERS).findOne({
        _id: parseObjectId(userId, 'userId'),
    });

    const customer = user?.localBilling?.customer;
    if (!customer) return { invoices: [] };
    try {
        return await listCustomerPaymentHistory(await resolveSettlementAdapter(customer), customer, 20, 0);
    } catch {
        return { invoices: [], unavailable: true };
    }
}
