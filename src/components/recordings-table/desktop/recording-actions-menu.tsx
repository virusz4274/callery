import { getRecordingCallerLabel } from '@/lib/recording-label';
import { Button, Dropdown, Tooltip } from '@heroui/react';
import { FileText, Play, MoreHorizontal, RefreshCcw, Trash2 } from 'lucide-react';
import type { Recording } from '@/lib/types';
import { useCanDeleteRecording, useTeamPolicy } from '@/hooks/use-team-policy';
import { enrichmentNeedsResume } from '@/lib/transcription/processing-errors';
import { useRecordingOrganization } from '@/hooks/use-recording-organization';

type RecordingActionsMenuProps = {
    recording: Recording;
    onOpenDialog: (recording: Recording) => void;
    onPlayRecording?: (recording: Recording) => void;
    onDeleteRequest: (recordings: Recording[]) => void;
    onRetryTranscription?: (recording: Recording) => void;
};

export function RecordingActionsMenu({
    recording,
    onOpenDialog,
    onPlayRecording,
    onDeleteRequest,
    onRetryTranscription,
}: RecordingActionsMenuProps) {
    const canDelete = useCanDeleteRecording();
    const team = useTeamPolicy();
    const organization = useRecordingOrganization(recording);
    const retryLabel = enrichmentNeedsResume(recording.processingStatus) ? 'Resume enrichment' : 'Retry transcription';
    const canRetry =
        (recording.transcriptionStatus === 'failed' ||
            recording.transcriptionStatus === 'pending' ||
            recording.transcriptionStatus === 'processing') &&
        onRetryTranscription;

    return (
        <>
            <Tooltip>
                <Button
                    isIconOnly
                    size="sm"
                    variant="ghost"
                    className="text-muted hover:text-accent"
                    aria-label={`Play audio for ${getRecordingCallerLabel(recording)}`}
                    onPress={() => (onPlayRecording || onOpenDialog)(recording)}
                >
                    <Play className="h-4 w-4" />
                </Button>
                <Tooltip.Content>Play audio</Tooltip.Content>
            </Tooltip>

            <Dropdown>
                <Button
                    isIconOnly
                    variant="ghost"
                    size="sm"
                    aria-label={`Actions for ${getRecordingCallerLabel(recording)}`}
                    className="h-8 w-8 text-muted hover:text-foreground"
                >
                    <MoreHorizontal className="h-4 w-4" />
                </Button>
                <Dropdown.Popover isNonModal={true}>
                    <Dropdown.Menu aria-label="Recording actions">
                        <Dropdown.Item key="view" textValue="Open recording" onPress={() => onOpenDialog(recording)}>
                            <div className="flex items-center gap-2">
                                <FileText className="h-4 w-4" /> Open recording
                            </div>
                        </Dropdown.Item>
                        {organization.canEdit && <Dropdown.Item key="star" textValue={recording.isStarred ? 'Unstar' : 'Star'} isDisabled={organization.pending} onPress={() => void organization.update({ isStarred: !recording.isStarred })}>{recording.isStarred ? 'Unstar' : 'Star'}</Dropdown.Item>}
                        {organization.canEdit && <Dropdown.Item key="archive" textValue={recording.isArchived ? 'Unarchive' : 'Archive'} isDisabled={organization.pending} onPress={() => void organization.update({ isArchived: !recording.isArchived })}>{recording.isArchived ? 'Unarchive' : 'Archive'}</Dropdown.Item>}
                        {organization.canEdit && <Dropdown.Item key="tags" textValue="Tags and organization" onPress={() => onOpenDialog(recording)}>Tags and organization</Dropdown.Item>}
                        {canRetry && (!team || team.transcriptionMode !== 'off') && (
                            <Dropdown.Item key="retry" textValue={retryLabel} onPress={() => onRetryTranscription(recording)}>
                                <div className="flex items-center gap-2">
                                    <RefreshCcw className="h-4 w-4 text-warning" /> {retryLabel}
                                </div>
                            </Dropdown.Item>
                        )}
                        {canDelete && <Dropdown.Item
                            key="delete"
                            className="text-danger"
                            textValue="Delete"
                            onPress={() => onDeleteRequest([recording])}
                        >
                            <div className="flex items-center gap-2">
                                <Trash2 className="h-4 w-4" /> Delete
                            </div>
                        </Dropdown.Item>}
                    </Dropdown.Menu>
                </Dropdown.Popover>
            </Dropdown>
        </>
    );
}
