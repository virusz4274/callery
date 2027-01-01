package com.getcallery.mobile.sync

import com.getcallery.mobile.api.ApiException
import com.getcallery.mobile.api.CalleryApi
import com.getcallery.mobile.api.Capabilities
import com.getcallery.mobile.api.UploadMetadata
import com.getcallery.mobile.api.UploadSource
import kotlinx.coroutines.CancellationException

interface RecordingSource : UploadSource {
    suspend fun fingerprint(): String
}

class LocalRecordingUnavailable : Exception()

/** Persist every transition needed to replay the same operation after a crash. */
class Transfer(
    private val api: CalleryApi,
    private val clock: () -> Long,
    private val newKey: () -> String,
    private val checkpoint: suspend (QueueEntry) -> Unit,
) {
    suspend fun run(initial: QueueEntry, file: RecordingSource) {
        var row = initial
        suspend fun save(next: QueueEntry) {
            checkpoint(next)
            row = next
        }
        try {
            val caps = api.capabilities()
            if (row.name.substringAfterLast('.', "").lowercase() !in caps.formats) {
                return save(row.blocked("This server does not support this file type."))
            }
            val mode = row.mode ?: chooseUploadMode(caps, row.size)
                ?: return save(row.blocked("This file exceeds the server upload limit."))
            // A completed server session is authoritative even if the user moved
            // the local original after the last part. Check the bytes only if the
            // server still needs to accept or finalize an upload from this device.
            val pinned = row.externalId?.takeIf { mode == "direct-multipart" && row.requestKey != null }
            val identity = pinned ?: file.fingerprint()
            if (row.externalId != null && row.externalId != identity) {
                return save(row.blocked("The original recording changed. Choose the file again."))
            }
            save(row.copy(
                externalId = identity,
                mode = mode,
                requestKey = row.requestKey ?: newKey(),
                state = "Uploading",
                error = null,
            ))
            val id = api.upload(
                metadata = UploadMetadata(row.name, row.size, MOBILE_SOURCE, identity, bulkImportId = row.bulkImportId),
                key = requireNotNull(row.requestKey),
                mode = mode,
                source = if (pinned == null) file else object : UploadSource by file {
                    private var checked = false
                    override suspend fun verify() {
                        if (!checked) {
                            if (file.fingerprint() != pinned) throw LocalRecordingUnavailable()
                            checked = true
                        }
                        file.verify()
                    }
                },
                sessionId = row.sessionId,
                onSession = { save(row.copy(sessionId = it)) },
                onProgress = { save(row.copy(progress = it)) },
            )
            save(row.receipt(id))
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: LocalRecordingUnavailable) {
            save(row.blocked("The file changed or is unavailable. Check access and choose it again."))
        } catch (failure: ApiException) {
            if (failure.status == 401) throw failure
            val stale = failure.code in setOf("upload_expired", "upload_cancelled", "direct_upload_unverified") ||
                failure.status == 404 && row.sessionId != null
            if (stale && row.externalId != null) {
                // Recording lists don't establish which import owns a recording.
                // A held retry must let the server check the hold with a fresh
                // request key and the same source, external ID and import ID.
                val existing = try {
                    if (row.bulkImportId != null) null else api.recordings(
                        archiveState = "all",
                        source = MOBILE_SOURCE,
                        externalId = row.externalId,
                    ).recordings.firstOrNull { it.source == MOBILE_SOURCE && it.externalId == row.externalId }
                } catch (lookup: Exception) {
                    if (lookup is CancellationException || lookup is ApiException && lookup.status == 401) throw lookup
                    return save(row.retryLater(
                        clock(), "Could not check the upload receipt. Will retry automatically.",
                        (lookup as? ApiException)?.retryAfterSeconds,
                    ))
                }
                return save(when {
                    existing == null -> row.copy(
                        mode = null, requestKey = null, sessionId = null, progress = 0,
                    ).retryLater(clock(), "Refreshing the upload session.", failure.retryAfterSeconds)
                    existing.fileName == row.name && existing.fileSize == row.size -> row.receipt(existing.id)
                    else -> row.blocked("This recording already exists with different details.")
                })
            }
            save(row.afterFailure(failure, clock()))
        } catch (_: Exception) {
            save(row.retryLater(clock(), "Could not reach Callery. Will retry automatically."))
        }
    }
}

fun chooseUploadMode(capabilities: Capabilities, size: Long): String? = when {
    size <= 0 || size > capabilities.maxFileSize -> null
    "direct-multipart" in capabilities.uploadModes -> "direct-multipart"
    "multipart-form" in capabilities.uploadModes && size <= capabilities.simpleUploadMaxFileSize -> "multipart-form"
    else -> null
}

fun QueueEntry.afterFailure(failure: ApiException, now: Long): QueueEntry = when {
    failure.status in listOf(408, 429) || failure.status >= 500 ||
        failure.code in setOf("upload_busy", "incomplete_upload", "upload_interrupted") ->
        retryLater(now, "Upload interrupted. Will retry automatically.", failure.retryAfterSeconds)
    failure.code in setOf("storage_quota_exceeded", "upload_capacity_exceeded") ->
        blocked("Storage or active upload limit reached. Retry when space is available.")
    failure.status == 403 || failure.status == 402 ->
        blocked("Uploads are unavailable for this account. Check your access and retry.")
    failure.code == "import_hold_mismatch" ->
        blocked("Callery did not confirm the import hold. Check Transcription before retrying.")
    failure.code == "upload_mismatch" ->
        blocked("The upload receipt does not match this file. Check the original before retrying.")
    failure.status == 409 -> blocked("A recording with conflicting details already exists. Review the original file.")
    failure.status == 413 -> blocked("This file exceeds the server upload limit.")
    else -> blocked("Upload rejected. Check the file format and try again.")
}
