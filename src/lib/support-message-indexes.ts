import type { InitializationIndexGroup } from './db/index-definitions';

export const SUPPORT_MESSAGE_INDEX_GROUPS: InitializationIndexGroup[] = [{ collection: 'support_messages', indexes: [
    { key: { deliveryStatus: 1, nextAttemptAt: 1, createdAt: 1 }, name: 'support_delivery_due' },
    { key: { deliveryStatus: 1, leaseUntil: 1 }, name: 'support_delivery_stale' },
    { key: { createdAt: -1, _id: -1 }, name: 'support_inbox_created' },
] }];
