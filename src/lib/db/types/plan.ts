import { ObjectId } from 'mongodb';

/**
 * Plan document stored in MongoDB.
 */
export interface Plan {
    _id: ObjectId;
    key: string;
    name: string;
    description?: string;
    price: number;
    currency: string;
    interval: 'monthly' | 'yearly' | 'lifetime' | 'trial';
    /** Installation prices in USD per weighted minute and per GiB of monthly peak storage.
     * Checkout uses the separately reviewed, published offer. */
    tariff?: { weightedMinute: number; storageGiB: number };
    /** Optional monthly storage pack templates. Amounts are in USD cents. */
    storagePacks?: { key: string; name: string; storageBytes: number; amountMinor: number }[];
    limits: {
        storage: number; // in bytes
        transcription: number; // in seconds
    };
    features: string[];
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
}

export type CreatePlanInput = Omit<Plan, '_id' | 'createdAt' | 'updatedAt' | 'tariff' | 'storagePacks'>;
export type UpdatePlanInput = Partial<CreatePlanInput>;

export interface PlanResponse {
    id: string;
    key: string;
    name: string;
    description?: string;
    price: number;
    currency: string;
    interval: 'monthly' | 'yearly' | 'lifetime' | 'trial';
    limits: {
        storage: number;
        transcription: number;
    };
    features: string[];
    isDefault: boolean;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
}
