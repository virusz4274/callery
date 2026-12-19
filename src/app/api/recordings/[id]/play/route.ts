
import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import { getUserFromRequest } from '@/lib/auth-utils';
import { getRecordingPlaybackForActor } from '@/lib/team-policy';
import { getSignedR2Url } from '@/lib/r2';
import { recordCompanyArchiveAccess } from '@/lib/company-archive-audit';

const privatePlaybackHeaders = { 'Cache-Control': 'private, no-store' };

export async function GET(
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    const authSubject = await getUserFromRequest(request);

    if (!authSubject) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers: privatePlaybackHeaders });
    }

    try {
        const { id } = await params;
        if (!ObjectId.isValid(id)) {
            return NextResponse.json({ error: 'Invalid recording id' }, { status: 400, headers: privatePlaybackHeaders });
        }
        const recording = await getRecordingPlaybackForActor(id, authSubject);

        if (!recording) {
            return NextResponse.json({ error: 'Recording not found' }, { status: 404, headers: privatePlaybackHeaders });
        }

        const { lifetime } = recording;
        const issuedAt = Date.now();
        const playbackUrl = await getSignedR2Url(recording.r2Key, lifetime);
        if (recording.companyAdmin) {
            await recordCompanyArchiveAccess(recording.companyAdmin, recording.authSubject, 'COMPANY_RECORDING_AUDIO_LINK', id, { channel: 'recording-api' });
        }

        return NextResponse.json({
            playbackUrl,
            issuedAt,
            expiresAt: issuedAt + lifetime * 1000
        }, { headers: privatePlaybackHeaders });
    } catch (error) {
        console.error('Error getting playback URL:', error);
        return NextResponse.json(
            { error: 'Failed to generate playback URL' },
            { status: 500, headers: privatePlaybackHeaders }
        );
    }
}
