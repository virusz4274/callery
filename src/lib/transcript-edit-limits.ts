export const MAX_SEGMENT_CHANGES = 100;

export function segmentIndexFromInput(input: string, length: number, previous: number): number {
    const segment = Number(input);
    return Number.isInteger(segment) && segment >= 1 && segment <= length ? segment - 1 : previous;
}
