import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

test('failed profile reads expose retry without mounting any editable settings', async t => {
    const hooks = registerHooks({ resolve(specifier, context, next) {
        if (!context.parentURL?.endsWith('/pages/settings-page.tsx')) return next(specifier, context);
        const stubs: Record<string, string> = {
            '@/hooks/use-mobile': 'export const useIsMobile = () => false',
            '@/hooks/use-settings-page': 'export const useSettingsPage = () => ({ isLoading: false, userProfile: null })',
            './settings/settings-header': 'export const SettingsHeader = () => null',
            './settings/settings-loading-state': 'export const SettingsLoadingState = () => "Loading"',
            './settings/settings-sidebar': 'export const SettingsSidebar = () => null',
            './settings/settings-tab-content': 'export const SettingsTabContent = () => "Save Settings"',
        };
        const source = stubs[specifier];
        return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(specifier, context);
    } });
    t.after(() => hooks.deregister());
    const { SettingsPage } = await import('./settings-page');
    const html = renderToStaticMarkup(createElement(SettingsPage));
    assert.match(html, /Retry/);
    assert.doesNotMatch(html, /Save Settings|Loading/);
});
