/**
 * Calculate the billed duration for a given audio duration in seconds.
 * Rounds up to the nearest 15-second block.
 * 
 * Examples:
 * - 10s -> 15s
 * - 15s -> 15s
 * - 16s -> 30s
 * - 77s -> 90s
 */
export function calculateBilledDuration(seconds: number): number {
    if (seconds <= 0) return 0;
    return Math.ceil(seconds / 15) * 15;
}

/** Managed provider calls require a duration verified from the uploaded media. */
export function isKnownAudioDuration(seconds: number): boolean {
    return Number.isFinite(seconds) && seconds > 0;
}

/** Keep every 15-second billing block visible, including the first one. */
export function formatWeightedMinutes(seconds: number) {
    return `${Number((seconds / 60).toFixed(2))} min`;
}
