// @ts-check
/** @typedef {{ active: number, async: number }} ProcessingCeilings */

/**
 * @param {string} name
 * @param {string | undefined} value
 * @param {number} fallback
 * @param {number} maximum
 */
function deploymentLimit(name, value, fallback, maximum) {
    const raw = value?.trim();
    if (!raw) return fallback;
    const parsed = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
        throw new Error(`${name} must be a whole number from 1 to ${maximum}.`);
    }
    return parsed;
}

/**
 * @param {boolean} managed
 * @param {Readonly<Record<string, string | undefined>>} [environment]
 * @returns {ProcessingCeilings}
 */
export function processingCeilings(managed, environment = process.env) {
    return {
        active: deploymentLimit('CALLERY_MAX_ACTIVE_JOBS', environment.CALLERY_MAX_ACTIVE_JOBS, managed ? 16 : 4, 64),
        async: deploymentLimit('CALLERY_MAX_PROVIDER_JOBS', environment.CALLERY_MAX_PROVIDER_JOBS, managed ? 64 : 8, 128),
    };
}
