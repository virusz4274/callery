export interface RecordingExportCursor {
    recordedAt: Date;
    id: string;
}

export interface RecordingQueryOptions {
    archiveState?: import('@/lib/recording-metadata').ArchiveState;
    isStarred?: boolean;
    tags?: string[];
    needsTranscription?: boolean;
    limit?: number;
    skip?: number;
    includeArchived?: boolean;
    search?: string;
    contactName?: string;
    contactId?: string;
    sortBy?: 'date' | 'duration';
    sortOrder?: 'asc' | 'desc';
    startDate?: string;
    endDate?: string;
}

export interface RecordingCountOptions {
    archiveState?: import('@/lib/recording-metadata').ArchiveState;
    isStarred?: boolean;
    tags?: string[];
    needsTranscription?: boolean;
    includeArchived?: boolean;
    search?: string;
    contactName?: string;
    contactId?: string;
    startDate?: string;
    endDate?: string;
}

export type DashboardStats = {
    totalRecordings: number;
    newThisMonth: number;
    unknownCallers: number;
    avgDuration: number;
};
