import { getCollection } from 'astro:content';
import { documentationPages } from '../lib/documentation';
import { siteConfig, siteUrl } from '../lib/site';

export async function GET() {
    const guides = (await getCollection('guides', ({ data }) => !data.draft))
        .sort((a, b) => a.id.localeCompare(b.id));
    const entry = (label: string, path: string, detail: string) =>
        `- [${label}](${siteUrl(path)}): ${detail}`;
    const index = [
        '# Callery',
        '',
        '> Callery stores, organizes and replays saved phone call recordings. Transcription is optional. Callery does not record live calls.',
        '',
        siteConfig.comingSoon
            ? 'Managed hosting is launching soon. The open-source web app can be self-hosted.'
            : 'Managed accounts are for individuals. The Android app can back up new recordings from a selected accessible folder. Use the web app for older files.',
        'For a company archive, use the self-hosted setup. Company administrators can retrieve employee uploads.',
        '',
        '## Product',
        '',
        entry('Callery', '/', 'Try a fictional recording and see how to organize recent and older calls.'),
        entry('Transcript search', '/search-call-recordings', 'Search by word or, when configured, by meaning across indexed transcripts.'),
        entry('Phone compatibility', '/phone-compatibility', 'Check a filename locally. Private dialer storage cannot be read.'),
        entry('Samsung recordings', '/samsung-call-recording-organizer', 'Copy original recordings without losing filenames.'),
        entry('Insurance agents', '/use-cases/insurance-agents', 'Verify a renewal callback in the original audio.'),
        entry('Small businesses', '/use-cases/small-business', 'Find the scope of a customer quote.'),
        ...(!siteConfig.comingSoon ? [entry('Pricing', '/pricing', 'Managed storage and transcription plans.')] : []),
        entry('Self-hosting', '/self-host', 'Infrastructure, optional processing providers and company access.'),
        entry('Integrations', '/developers', 'Connect a CRM or an approved AI assistant.'),
        entry('Support', '/support', 'Where to get help.'),
        entry('Privacy policy', '/privacy-policy', 'Data handling.'),
        entry('Terms of service', '/terms-of-service', 'Account and service terms.'),
        '',
        '## Public documentation',
        '',
        ...documentationPages.map(page => entry(page.title, `/docs/${page.slug}.md`, page.description)),
        '',
        '## Phone setup and import guides',
        '',
        entry('Call recording setup', '/call-recording', 'Recording availability depends on region, device and dialer.'),
        entry('Import guides', '/guides', 'Keep a separate copy of your original recordings.'),
        ...guides.map(guide => entry(guide.data.title, `/guides/${guide.id}`, guide.data.description)),
        '',
    ];
    return new Response(index.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}
