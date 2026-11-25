import { revalidatePath } from 'next/cache';
import type { User } from '@/lib/db/types';
import { getPlanDisplayName } from '@/lib/plans';
import { toUserResponse } from '@/lib/db/converters';

function escapeRegex(input: string): string {
    return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildUserSearchQuery(search?: string): Record<string, unknown> {
    const normalizedSearch = search?.trim();
    if (!normalizedSearch) {
        return {};
    }

    const safePattern = escapeRegex(normalizedSearch.slice(0, 120));

    return {
        $or: [
            { email: { $regex: safePattern, $options: 'i' } },
            { name: { $regex: safePattern, $options: 'i' } },
            { firstName: { $regex: safePattern, $options: 'i' } },
            { lastName: { $regex: safePattern, $options: 'i' } },
        ],
    };
}

export function serializeUser(user: User, planName?: string) {
    return toUserResponse(user, planName ?? getPlanDisplayName(user.planKey));
}

export function revalidateAdminUsers(userId?: string) {
    revalidatePath('/admin/users');

    if (userId) {
        revalidatePath(`/admin/users/${userId}`);
    }
}
