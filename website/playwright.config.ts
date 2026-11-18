import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';

export default defineConfig({
    testDir: './e2e',
    outputDir: fileURLToPath(new URL('../test-results/website/', import.meta.url)),
    fullyParallel: false,
    forbidOnly: Boolean(process.env.CI),
    retries: process.env.CI ? 1 : 0,
    workers: 1,
    reporter: 'list',
    use: { browserName: 'chromium', trace: 'retain-on-failure', reducedMotion: 'reduce' },
    projects: [
        { name: 'desktop', use: { viewport: { width: 1440, height: 900 } } },
        { name: 'mobile', use: { viewport: { width: 390, height: 844 } } },
        { name: 'tablet', use: { viewport: { width: 900, height: 1024 } } },
        { name: 'landscape', use: { viewport: { width: 568, height: 320 } } },
    ],
});
