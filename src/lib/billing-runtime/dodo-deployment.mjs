// @ts-check
import productionProfile from '../../../deployment/production.json' with { type: 'json' };

const marketingHost = new URL(productionProfile.websiteOrigin).hostname;

/**
 * @param {string | undefined} value
 * @returns {'off' | 'test' | 'live' | null}
 */
export function parseDodoMode(value) {
    if (value === undefined) return 'off';
    return value === 'off' || value === 'test' || value === 'live' ? value : null;
}

/**
 * @param {string | undefined} value
 * @param {'test' | 'live'} mode
 */
export function getDodoAppOrigin(value, mode) {
    const app = URL.parse(value ?? '');
    if (!app || app.protocol !== 'https:' || app.username || app.password) return null;
    if (mode === 'live' && app.origin !== productionProfile.appOrigin) return null;
    if (mode === 'test' && app.hostname.replace(/\.$/, '') === marketingHost) return null;
    return app.origin;
}
