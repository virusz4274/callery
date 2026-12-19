import { format, subDays } from 'date-fns';

/** Date inputs are local calendar days. Send explicit instants to every reader. */
export function localDateBounds(start?: string, end?: string) {
    const instant = (day: string | undefined, time: string) => {
        if (!day) return undefined;
        const date = new Date(`${day}T${time}`);
        return Number.isFinite(+date) ? date.toISOString() : day;
    };
    return { startDate: instant(start, '00:00:00.000'), endDate: instant(end, '23:59:59.999') };
}

export function recentWeek(today = new Date()) {
    return { startDate: format(subDays(today, 6), 'yyyy-MM-dd'), endDate: format(today, 'yyyy-MM-dd') };
}

// The query uses commas as separators. Encode each tag separately so punctuation
// inside one tag survives saved views and mobile filter round trips.
export function encodeTags(tags?: string[]) {
    return tags?.map(tag => encodeURIComponent(tag)).join(',') || undefined;
}

export function decodeTags(value: string) {
    return value.split(',').map(tag => {
        try { return decodeURIComponent(tag).trim(); }
        catch { return tag.trim(); }
    }).filter(Boolean).slice(0, 50);
}
