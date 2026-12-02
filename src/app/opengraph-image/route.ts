import { ImageResponse } from 'next/og';
import { createElement } from 'react';
import { MarketingSocialPreview } from '@/components/marketing/social-preview';

export const dynamic = 'force-static';

export function GET() {
    return new ImageResponse(createElement(MarketingSocialPreview), { width: 1200, height: 630 });
}
