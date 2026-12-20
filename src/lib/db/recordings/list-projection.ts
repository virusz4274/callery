const statusFields = {
    _id: 1, updatedAt: 1, transcriptionStatus: 1, transcriptionQueuedJobId: 1,
    transcriptionEnrichmentPending: 1, 'transcriptRefresh.id': 1, processingStatus: 1, summary: 1, searchIndex: 1,
    derivedContentStale: 1, speakerNames: 1, transcriptionProvider: 1, transcriptionModel: 1,
    transcriptionCostMultiplier: 1, languageCode: 1, 'transcriptEdit.version': 1, 'transcriptEdit.updatedAt': 1,
    hasTranscript: { $isArray: '$fullTranscript' },
    transcriptExcerpt: { $cond: [{ $isArray: '$fullTranscript' },
        { $substrCP: [{ $convert: { input: { $arrayElemAt: ['$fullTranscript.text', 0] }, to: 'string', onNull: '', onError: '' } }, 0, 512] }, ''] },
} as const;

export const RECORDING_STATUS_PROJECTION = statusFields;

export const RECORDING_LIST_PROJECTION = {
    ...statusFields, authSubject: 1, contactId: 1, contactName: 1, phoneNumber: 1, r2Key: 1,
    fileName: 1, standardizedDisplayName: 1, fileSize: 1, mimeType: 1, duration: 1,
    recordedAt: 1, recordingDateKey: 1, createdAt: 1, tags: 1, isStarred: 1, isArchived: 1,
    bulkImportId: 1, transcriptionBatchId: 1,
} as const;
