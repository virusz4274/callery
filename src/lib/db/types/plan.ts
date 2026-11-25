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
    limits: {
        storage: number; // in bytes
        transcription: number; // in seconds
    };
    features: string[];
    isActive: boolean;
    createdAt: Date;
    updatedAt: Date;
}

export type CreatePlanInput = Omit<Plan, '_id' | 'createdAt' | 'updatedAt'>;
export type UpdatePlanInput = Partial<Omit<Plan, '_id' | 'createdAt' | 'updatedAt'>>;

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
