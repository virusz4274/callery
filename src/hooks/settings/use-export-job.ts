import { useEffect, useState } from 'react';
import { getExportStatus, retryExport, startExport } from '@/app/actions/export';
import type { ExportJobResponse } from '@/lib/db/types';

type ToastFn = (params: {
    title: string;
    description?: string;
    status: 'success' | 'danger';
}) => void;

export function useExportJob(toast: ToastFn) {
    const [exportJob, setExportJob] = useState<ExportJobResponse | null>(null);
    const [isExportStarting, setIsExportStarting] = useState(false);

    useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let active = true;

        const checkStatus = async () => {
            let delay = 5000;
            try {
                const status = await getExportStatus();
                if (!active) return;
                setExportJob(status);
                if (status?.status === 'pending' || status?.status === 'processing') delay = 3000;
                else {
                    const part = status?.status === 'completed' ? status.parts[0] : status?.previousArchive?.parts[0];
                    if (!part) return;
                    delay = Math.max(5000, Date.parse(part.expiresAt) - Date.now() - 60_000);
                }
            } catch { /* Retry even when the initial request failed. */ }
            if (active) timer = setTimeout(checkStatus, delay);
        };

        if (!isExportStarting) void checkStatus();

        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [isExportStarting]);

    const handleStartExport = async () => {
        if (isExportStarting) return;
        setIsExportStarting(true);
        try {
            const result = await startExport();
            if (result.success && 'cached' in result && result.cached) {
                const current = await getExportStatus();
                setExportJob(current);
                toast({ title: current?.status === 'completed' ? 'Existing export available' : 'Export already in progress', status: 'success' });
            } else if (result.success) {
                toast({
                    title: 'Export Queued',
                    description: 'Check this panel for progress and download links.',
                    status: 'success',
                });
                setExportJob({ id: result.jobId, status: 'pending', progress: 0, parts: [], createdAt: new Date().toISOString() });
            } else {
                toast({ title: 'Export Failed', description: result.message || 'Could not start export.', status: 'danger' });
            }
        } catch {
            toast({ title: 'Error', description: 'Failed to start export.', status: 'danger' });
        } finally {
            setIsExportStarting(false);
        }
    };

    const handleRetryExport = async () => {
        if (!exportJob || isExportStarting) return;
        setIsExportStarting(true);
        try {
            const result = await retryExport(exportJob.id);
            if (result.success) {
                toast({ title: 'Export Retry Queued', description: exportJob.missingAudio ? 'The archive will be rebuilt to include restored audio.' : 'Your existing archive will resume from its saved progress.', status: 'success' });
                setExportJob({ ...exportJob, status: 'pending', error: undefined, parts: [], missingAudio: undefined, retryAvailable: false, retryUnavailableReason: undefined });
            } else {
                toast({ title: 'Export Retry Unavailable', description: result.message, status: 'danger' });
                const current = await getExportStatus();
                setExportJob(current);
            }
        } catch {
            toast({ title: 'Error', description: 'Failed to queue the export retry.', status: 'danger' });
        } finally {
            setIsExportStarting(false);
        }
    };

    return {
        exportJob,
        isExportStarting,
        handleStartExport,
        handleRetryExport,
    };
}
