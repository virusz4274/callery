import { FOUNDER_STORAGE_MAX_MINOR, STORAGE_OVERFLOW_BYTES } from '../../../shared/postpaid-terms';

const gib = 1024 ** 3;
export type EstimatePlan = {
    key: string;
    name: string;
    price: number;
    interval: 'monthly' | 'lifetime';
    storageBytes: number;
    weightedMinutes: number;
    storageRate: number;
    storagePacks: readonly { storageBytes: number; amountMinor: number }[];
    providers: { id: string; name: string; weight: number; weightedRate: number }[];
    minimumRecording: number;
};

export const scenarios = [
    { label: 'Audio only', storage: 16, minutes: 0, plan: 'standard' },
    { label: 'Occasional', storage: 8, minutes: 120, plan: 'standard' },
    { label: 'Backlog', storage: 100, minutes: 900, plan: 'pro' },
];

const currency = new Intl.NumberFormat('en-US', { currency: 'USD', style: 'currency' });
const number = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });

/** Monthly budget for one provider. Only the displayed amounts are rounded to cents. */
export function estimate(plan: EstimatePlan, providerId: string, storage: number, minutes: number) {
    const provider = plan.providers.find(option => option.id === providerId);
    if (!provider || !Number.isFinite(storage) || storage < 0 || !Number.isFinite(minutes) || minutes < 0) {
        return { error: 'Enter zero or more for both storage and minutes.' };
    }

    // A subscription can have one prepaid pack and a limited amount of extra storage.
    // Compare all fitting combinations, including no pack, without changing the plan.
    const lifetime = plan.interval === 'lifetime';
    const choices = [{ storageBytes: 0, amountMinor: 0 }, ...plan.storagePacks];
    const best = choices.flatMap(pack => {
        const extraBytes = Math.max(0, storage * gib - plan.storageBytes - pack.storageBytes);
        const usage = extraBytes / gib * plan.storageRate;
        if (lifetime ? usage > FOUNDER_STORAGE_MAX_MINOR / 100 : extraBytes > STORAGE_OVERFLOW_BYTES) return [];
        return [{ pack, usage, total: usage + pack.amountMinor / 100 }];
    }).sort((a, b) => a.total - b.total)[0];
    if (!best) {
        const max = lifetime
            ? plan.storageBytes / gib + FOUNDER_STORAGE_MAX_MINOR / 100 / plan.storageRate
            : (plan.storageBytes + STORAGE_OVERFLOW_BYTES + Math.max(...choices.map(pack => pack.storageBytes))) / gib;
        return { error: 'This plan supports up to ' + number.format(max) + ' GiB. Reduce storage or try another plan.' };
    }

    const weighted = minutes * provider.weight;
    const extra = Math.max(0, weighted - plan.weightedMinutes);
    const audio = extra * provider.weightedRate;
    const total = (lifetime ? 0 : plan.price) + best.total + audio;
    if (!Number.isFinite(total)) return { error: 'Enter a smaller amount of storage or minutes.' };
    const lines = [];
    if (!lifetime) lines.push([plan.name + ' subscription', currency.format(plan.price)]);
    if (best.pack.storageBytes) lines.push([number.format(best.pack.storageBytes / gib) + ' GiB storage pack', currency.format(best.pack.amountMinor / 100)]);
    lines.push([lifetime ? 'Storage' : 'Extra storage', best.usage === 0 ? 'No charge' : currency.format(best.usage)]);
    lines.push([lifetime ? 'Transcription' : 'Extra transcription', audio === 0 ? 'No charge' : currency.format(audio)]);

    const details = [
        lifetime ? 'Plus ' + currency.format(plan.price) + ' once for ' + plan.name + '.' :
            'Includes ' + number.format(plan.storageBytes / gib) + ' GiB and ' + number.format(plan.weightedMinutes) + ' weighted minutes.',
        minutes === 0 ? 'No transcription this month.' :
            number.format(minutes) + ' audio minutes at ' + number.format(provider.weight) + '× use ' + number.format(weighted) + ' weighted minutes.',
        extra > 0 && plan.minimumRecording > 0 ? 'Excludes the ' + plan.minimumRecording.toLocaleString('en-US', {
            style: 'currency', currency: 'USD', maximumFractionDigits: 10,
        }) + ' minimum per paid recording. Your total may be higher.' : '',
    ];
    return { total: currency.format(total), lines, details: details.filter(Boolean).join(' ') };
}
