import { useEffect, useEffectEvent, useState } from 'react';
import { getExportStatus, retryExport, startExport } from '@/app/actions/export';
import type { ExportJobResponse } from '@/lib/db/types';

type ToastFn = (params: {
    title: string;
    description?: string;
    status: 'success' | 'danger';
}) => void;

export function useExportJob(toast: ToastFn, employeeId?: string, exportId?: string) {
    const [status, setStatus] = useState<{ exportId?: string; job: ExportJobResponse | null }>();
    const [isExportStarting, setIsExportStarting] = useState(false);
    const exportLoaded = Boolean(status && status.exportId === exportId);
    const exportJob = exportLoaded ? status?.job ?? null : null;

    const reportStatusError = useEffectEvent(() => toast({
        title: 'Export status unavailable', description: 'Checking again automatically.', status: 'danger',
    }));
    useEffect(() => {
        let warned = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let active = true;

        const checkStatus = async () => {
            let delay = 5000;
            try {
                const status = await getExportStatus(employeeId, exportId);
                if (!active) return;
                warned = false;
                setStatus({ exportId, job: status });
                if (status?.status === 'pending' || status?.status === 'processing') delay = 3000;
                else {
                    const expiries = [status?.parts[0], status?.previousArchive?.parts[0]].flatMap(part => part ? [Date.parse(part.expiresAt)] : []);
                    if (!expiries.length) return;
                    delay = Math.max(5000, Math.min(...expiries) - Date.now() - 60_000);
                }
            } catch {
                if (active && !warned) reportStatusError();
                warned = true;
            }
            if (active) timer = setTimeout(checkStatus, delay);
        };

        if (!isExportStarting) void checkStatus();

        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [isExportStarting, employeeId, exportId]);

    const target: [] | [string] = employeeId ? [employeeId] : [];
    const handleStartExport = async () => {
        if (isExportStarting || exportId !== undefined) return;
        setIsExportStarting(true);
        try {
            const result = await startExport(...target);
            if (result.success && 'cached' in result && result.cached) {
                const current = await getExportStatus(...target);
                setStatus({ job: current });
                if (current?.missingAudio) {
                    toast({ title: 'Existing export has missing audio', description: 'Review the incomplete archive before rebuilding.', status: 'danger' });
                } else {
                    toast({ title: current?.status === 'completed' ? 'Existing export available' : 'Export already in progress', status: 'success' });
                }
            } else if (result.success) {
                toast({
                    title: 'Export Queued',
                    description: 'Check this panel for progress and download links.',
                    status: 'success',
                });
                setStatus({ job: { id: result.jobId, status: 'pending', progress: 0, parts: [], createdAt: new Date().toISOString() } });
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
            const result = await retryExport(exportJob.id, ...target);
            if (result.success) {
                toast({ title: 'Export Retry Queued', description: exportJob.missingAudio ? 'The archive will be rebuilt to include restored audio.' : 'Your existing archive will resume from its saved progress.', status: 'success' });
                setStatus({ exportId, job: { ...exportJob, status: 'pending', error: undefined, retryAvailable: false, retryUnavailableReason: undefined } });
            } else {
                toast({ title: 'Export Retry Unavailable', description: result.message, status: 'danger' });
                const current = await getExportStatus(employeeId, exportId);
                setStatus({ exportId, job: current });
            }
        } catch {
            toast({ title: 'Error', description: 'Failed to queue the export retry.', status: 'danger' });
        } finally {
            setIsExportStarting(false);
        }
    };

    return {
        exportJob,
        exportLoaded,
        isExportStarting,
        handleStartExport,
        handleRetryExport,
    };
}
