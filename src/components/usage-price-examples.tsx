import type { UsagePricePresentation } from '@/lib/billing/usage-presentation';
import { formatUsageUsd } from '@/lib/marketing-pricing';

export function UsagePriceExamples({ pricing }: { pricing: UsagePricePresentation }) {
    if (!pricing.ready) return <p className="text-sm text-muted">Usage prices are awaiting verification.</p>;
    const weightedMinute = pricing.transcriptionUsdPerWeightedMinute ?? pricing.providers.find(provider => provider.multiplier === 1)?.usdPerMinute;
    return <div className="space-y-2 text-sm text-muted">
        <ul className="space-y-1">
            {weightedMinute !== undefined && <li>{formatUsageUsd(weightedMinute)} per weighted minute</li>}
            {pricing.storageUsdPerGiB !== undefined && <li>{formatUsageUsd(pricing.storageUsdPerGiB)} per GiB per month</li>}
            {Number(pricing.minimumRecordingUsd) > 0 && <li>Minimum charge for a recording with billable usage is {formatUsageUsd(pricing.minimumRecordingUsd)}.</li>}
        </ul>
        {pricing.providers.length > 0 && <details>
            <summary className="min-h-8 cursor-pointer content-center font-medium text-foreground">Audio-minute rates by provider</summary>
            <ul className="space-y-1 pt-1">
                {pricing.providers.map(provider => <li key={provider.id}>{provider.name} · {formatUsageUsd(provider.usdPerMinute)} per audio minute ({provider.multiplier}× weight)</li>)}
            </ul>
        </details>}
    </div>;
}
