import { numericInput } from '@/lib/admin-validation';
import { useState } from 'react';
import type { PlanResponse } from '@/lib/db/types';
import type { PlanFormValues } from './types';

export const DEFAULT_PLAN_FORM_VALUES: PlanFormValues = {
    key: '',
    name: '',
    description: '',
    price: '0',
    interval: 'monthly',
    storageGB: '5',
    transcriptionMinutes: '60',
    featuresInput: '',
    isActive: true,
};

function toFormValues(plan: PlanResponse): PlanFormValues {
    return {
        key: plan.key,
        name: plan.name,
        description: plan.description || '',
        price: plan.price.toString(),
        interval: plan.interval,
        storageGB: (plan.limits.storage / (1024 * 1024 * 1024)).toString(),
        transcriptionMinutes: (plan.limits.transcription / 60).toString(),
        featuresInput: plan.features.join('\n'),
        isActive: plan.isActive,
    };
}

export function getInitialPlanFormValues(planToEdit?: PlanResponse | null): PlanFormValues {
    if (planToEdit) {
        return toFormValues(planToEdit);
    }

    return DEFAULT_PLAN_FORM_VALUES;
}

export function usePlanFormState(initialValues: PlanFormValues) {
    const [values, setValues] = useState<PlanFormValues>(initialValues);

    const setField = <K extends keyof PlanFormValues>(key: K, value: PlanFormValues[K]) => {
        setValues((prev) => ({ ...prev, [key]: value }));
    };

    return {
        values,
        setField,
    };
}

export function buildPlanPayload(values: PlanFormValues, original?: PlanResponse | null) {
    return {
        key: values.key.trim(),
        name: values.name.trim(),
        description: values.description,
        price: numericInput(values.price),
        currency: 'USD',
        interval: values.interval,
        limits: values.key.trim() === 'internal' ? { storage: 0, transcription: 0 } : {
            storage: original && values.storageGB === String(original.limits.storage / 1024 ** 3) ? original.limits.storage : numericInput(values.storageGB) * 1024 ** 3,
            transcription: original && values.transcriptionMinutes === String(original.limits.transcription / 60) ? original.limits.transcription : numericInput(values.transcriptionMinutes) * 60,
        },
        features: values.featuresInput.split('\n').filter((feature) => feature.trim()),
        isActive: values.isActive,
    };
}
