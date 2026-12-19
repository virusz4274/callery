'use client';

import type { useRecordingWorkspace } from '@/hooks/use-recording-workspace';
import type { Recording } from '@/lib/types';
import { RecordingDetailsDialog } from '@/components/recording-details-dialog';
import { WorkspaceFeedback } from './workspace-feedback';
import { useSWRConfig } from 'swr';
import { useUser } from '@/lib/auth/client';
import { invalidateSemanticResult, recordingSearchChanged } from '@/lib/search/cache';

export function RecordingWorkspace({ workspace, onUpdated }: {
  workspace: ReturnType<typeof useRecordingWorkspace>;
  onUpdated?: (recording: Recording) => Promise<void> | void;
}) {
  const { mutate } = useSWRConfig();
  const { user } = useUser();
  if (!workspace.id) return null;
  if (!workspace.recording) return <WorkspaceFeedback error={workspace.error} onClose={workspace.close} onRetry={() => void workspace.retry()} />;
  return <RecordingDetailsDialog key={`${user?.id}:${workspace.id}`} recording={workspace.recording}
    autoPlay={workspace.autoPlay}
    initialTarget={workspace.initialTarget}
    onOpenChange={open => { if (!open) workspace.close(); }}
    onRecordingUpdated={async recording => {
      const changed = recordingSearchChanged(workspace.recording, recording);
      await workspace.update(recording);
      if (changed && user) await mutate(key => Array.isArray(key) && key[0] === 'semantic-search' && key[1] === user.id, invalidateSemanticResult, { revalidate: false });
      try { await onUpdated?.(recording); } catch { /* The accepted update is already visible; the list retains its retry state. */ }
    }} />;
}
