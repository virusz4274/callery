/** Keep the UTC time and clamp the original day in shorter months. */
export function utcMonthBoundary(anchor: Date, offset: number) {
    const date = new Date(anchor);
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + offset);
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
    return date;
}
