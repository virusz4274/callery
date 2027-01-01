package com.getcallery.mobile.api

import io.ktor.utils.io.ByteWriteChannel
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** Only protocol codes cross the UI/logging boundary. Server text may contain private data. */
class ApiException(
    val status: Int,
    val code: String,
    val retryAfterSeconds: Long? = null,
) : Exception("Callery request failed ($status, $code)")

@Serializable
class OAuthTokens(
    @SerialName("access_token") val accessToken: String,
    @SerialName("refresh_token") val refreshToken: String? = null,
    @SerialName("expires_in") val expiresIn: Long,
)

@Serializable
data class Capabilities(
    val uploadModes: List<String>,
    val maxFileSize: Long,
    val simpleUploadMaxFileSize: Long,
    val formats: List<String>,
    val partSize: Long,
    val maxTranscriptionFileSize: Long? = null,
    val uploadSessionSeconds: Long? = null,
    val signedUrlSeconds: Long? = null,
    val authenticationMethods: List<String> = emptyList(),
)

@Serializable
data class User(val id: String, val name: String = "", val role: String = "")

@Serializable
data class Processing(val mode: String, val provider: String? = null)

@Serializable
data class Provider(
    val id: String, val name: String, val multiplier: Double,
    val maximumAudioSeconds: Int? = null, val canReceiveLongRecordings: Boolean = false,
    val isInstanceDefault: Boolean = false,
)

@Serializable
data class RecordingProcessing(val state: String, val processingStatus: ProcessingStatus? = null)

@Serializable
data class Plan(
    val name: String,
    val status: String,
    val accessUntil: String? = null,
    val transcriptionUsed: Double,
    val transcriptionReserved: Double,
    val transcriptionAllocation: Double,
    val storageAllowance: Double,
)

@Serializable
data class Me(
    val user: User,
    val scopes: List<String>,
    val storageUsed: Double,
    val storageAllocation: Double,
    val processing: Processing,
    val storageUnlimited: Boolean = false,
    val expiresAt: String? = null,
    val retention: String? = null,
    val plan: Plan? = null,
    val company: Boolean = false,
)

@Serializable
data class Recording(
    val id: String,
    val fileName: String,
    val fileSize: Long,
    val recordedAt: String,
    val duration: Double = 0.0,
    val displayName: String? = null,
    val contactName: String? = null,
    val contactId: String? = null,
    val phoneNumber: String? = null,
    val summary: String? = null,
    val mimeType: String? = null,
    val languageCode: String? = null,
    val transcriptionStatus: String = "pending",
    val processingStatus: ProcessingStatus? = null,
    val processingProgress: ProcessingProgress? = null,
    val isArchived: Boolean = false,
    val isStarred: Boolean = false,
    val tags: List<String> = emptyList(),
    val matches: List<SearchMatch> = emptyList(),
    val source: String? = null,
    val externalId: String? = null,
    val speakerNames: Map<String, String> = emptyMap(),
    val derivedContentStale: Map<String, Boolean> = emptyMap(),
    val transcript: List<TranscriptSegment>? = null,
    val transcriptionProvider: String? = null,
    val transcriptionModel: String? = null,
    val processing: RecordingProcessing? = null,
    val transcriptRevision: String? = null,
    val transcriptVersion: Int = 0,
    val transcriptRefreshPending: Boolean = false,
)

@Serializable
data class RecordingPage(
    val recordings: List<Recording>,
    val page: Int,
    val totalCount: Int,
    val totalPages: Int? = null,
    val hasMore: Boolean = totalPages != null && page < totalPages,
    val mode: String? = null,
    val fallbackReason: String? = null,
    val coverage: SearchCoverage? = null,
)

@Serializable
data class SearchCoverage(val ready: Int, val pending: Int, val failed: Int, val total: Int)

@Serializable
data class SearchMatch(
    val text: String,
    val segmentIndex: Int,
    val transcriptRevision: String,
    val offset: Int? = null,
    val start: Double? = null,
    val end: Double? = null,
)

@Serializable
data class TranscriptSegment(
    val segmentIndex: Int = -1,
    val text: String,
    val speakerId: String? = null,
    val speakerLabel: String? = null,
    val start: Double? = null,
    val end: Double? = null,
    val from: Int = 0,
    val to: Int = from + text.length,
    val transliteratedText: String? = null,
)

@Serializable
data class TranscriptPage(
    val recordingId: String,
    val revision: String,
    val segments: List<TranscriptSegment>,
    val totalSegments: Int,
    val nextCursor: String? = null,
    val transcriptionStatus: String = "pending",
)

@Serializable
data class TranscriptContext(
    val recordingId: String,
    val revision: String,
    val segments: List<TranscriptSegment>,
    val anchorSegmentIndex: Int,
    val anchorOffset: Int,
    val truncated: Boolean,
)

@Serializable
data class ContactResult(val status: String, val contacts: List<ContactMatch>, val hasMore: Boolean)

@Serializable
data class ContactMatch(val contactId: String, val name: String, val lastRecordedAt: String)

@Serializable
data class ProcessingStatus(
    val stage: String,
    val state: String,
    val code: String? = null,
    val retryAction: String? = null,
    val providerOutcome: String? = null,
)

@Serializable
data class ProcessingProgress(val transcriptAvailable: Boolean, val enrichmentState: String)

@Serializable
data class RecordingStatus(
    val id: String,
    val found: Boolean,
    val transcriptionStatus: String? = null,
    val processingStatus: ProcessingStatus? = null,
    val processingProgress: ProcessingProgress? = null,
    val summaryAvailable: Boolean = false,
    val deletionPending: Boolean = false,
)

@Serializable
data class TranscriptionJob(val jobId: String, val recordingId: String, val state: String)

@Serializable
class DownloadLink(val url: String, val expiresAt: String)

@Serializable
data class UploadMetadata(
    val fileName: String,
    val fileSize: Long,
    val source: String,
    val externalId: String,
    val mimeType: String? = null,
    val recordedAt: String? = null,
    val bulkImportId: String? = null,
)

/** Reopen the original file, write exactly [length] bytes and leave [output] open. */
fun interface UploadSource {
    suspend fun writeRange(offset: Long, length: Long, output: ByteWriteChannel)
    suspend fun verify() {}
}
