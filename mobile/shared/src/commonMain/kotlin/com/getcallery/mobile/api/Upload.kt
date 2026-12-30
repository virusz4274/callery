package com.getcallery.mobile.api

import io.ktor.client.request.header
import io.ktor.client.request.put
import io.ktor.client.request.setBody
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.content.OutgoingContent
import io.ktor.http.isSuccess
import io.ktor.utils.io.ByteWriteChannel
import io.ktor.utils.io.writeFully
import kotlinx.serialization.Serializable
import kotlin.uuid.Uuid

internal suspend fun CalleryApi.uploadRecording(
    metadata: UploadMetadata,
    key: String,
    mode: String,
    source: UploadSource,
    sessionId: String?,
    onSession: suspend (String) -> Unit,
    onProgress: suspend (Long) -> Unit,
): String {
    require(metadata.fileSize in 1..5_368_709_120L)
    require(key.length in 1..200 && key.all { it in '!'..'~' })
    if (mode == "multipart-form") {
        val receipt = post<UploadSession>("recordings") {
            header("Idempotency-Key", key)
            setBody(StreamingForm(metadata, source))
        }
        return receipt.checked(metadata).receipt()
    }
    require(mode == "direct-multipart")

    // A lost initialization response can also be retried by key. Reconcile with storage
    // before opening the file, including after process death or a lost completion response.
    val id = sessionId ?: post<UploadSession>("uploads") {
        header("Idempotency-Key", key)
        jsonBody(metadata)
    }.let { initialized ->
        initialized.checked(metadata)
        if (initialized.state == "completed") return initialized.receipt()
        pathId(initialized.id).also { onSession(it) }
    }
    val path = "uploads/${pathId(id)}"
    val session = get<UploadSession>(path).checked(metadata, id)
    when (session.state) {
        "completed" -> return session.receipt()
        "expired", "cancelled" -> throw ApiException(410, "upload_expired")
        "uploading" -> {
            // A restarted transfer can check its pinned identity here, after the
            // server had a chance to return a previously committed receipt.
            source.verify()
            putMissingParts(path, session, source, onProgress)
            source.verify()
        }
        "finalizing" -> Unit
        else -> throw ApiException(409, "upload_busy", 5)
    }
    return post<UploadSession>("$path/complete") { jsonBody(emptyMap<String, String>()) }.checked(metadata, id).receipt()
}

private suspend fun CalleryApi.putMissingParts(
    path: String,
    session: UploadSession,
    source: UploadSource,
    onProgress: suspend (Long) -> Unit,
) {
    if (session.partSize <= 0 || session.partCount !in 1..10_000 ||
        session.partCount.toLong() != (session.fileSize - 1) / session.partSize + 1
    ) throw ApiException(502, "invalid_part_layout")
    fun offset(number: Int) = (number - 1) * session.partSize
    fun length(number: Int) = minOf(session.partSize, session.fileSize - offset(number))
    val confirmed = session.parts.associateBy { it.partNumber }
    val missing = (1..session.partCount).filter { confirmed[it]?.size != length(it) }
    var sent = session.fileSize - missing.sumOf { length(it) }
    onProgress(sent)
    for (numbers in missing.chunked(8)) {
        val signed = post<PartBatch>("$path/parts") { jsonBody(mapOf("partNumbers" to numbers)) }
        val parts = signed.parts.associateBy { it.partNumber }
        for (number in numbers) {
            val part = parts[number]
            if (part == null || part.size != length(number) || part.method != "PUT") {
                throw ApiException(502, "invalid_part")
            }
            checkStorageUrl(part.url)
            // Never use the bearer-authenticated API helpers for a storage request.
            val response = client.put(part.url) {
                for ((name, value) in part.headers) {
                    when (name.lowercase()) {
                        "content-length" -> if (value.toLongOrNull() != part.size) throw ApiException(502, "invalid_part")
                        "content-type" -> header(HttpHeaders.ContentType, value)
                        else -> throw ApiException(502, "invalid_storage_header")
                    }
                }
                setBody(object : OutgoingContent.WriteChannelContent() {
                    override val contentLength = part.size
                    override suspend fun writeTo(channel: ByteWriteChannel) =
                        source.writeRange(offset(number), part.size, channel)
                })
            }
            if (!response.status.isSuccess()) {
                // Expired signed URLs need new part authorizations, not a new Callery login.
                if (response.status.value in listOf(401, 403)) throw ApiException(503, "storage_authorization", 30)
                throw ApiException(response.status.value, "storage_upload_failed", response.headers[HttpHeaders.RetryAfter]?.toLongOrNull())
            }
            sent += part.size
            onProgress(sent)
        }
    }
}

/** The server needs the UTF-8 metadata before the byte stream. A static form filename
 * keeps arbitrary caller names out of headers. Only this small frame is held in memory. */
private class StreamingForm(metadata: UploadMetadata, private val source: UploadSource) :
    OutgoingContent.WriteChannelContent() {
    private val boundary = "callery-${Uuid.random()}"
    private val size = metadata.fileSize
    private val prefix = (
        "--$boundary\r\nContent-Disposition: form-data; name=\"metadata\"\r\n\r\n" +
            json.encodeToString(metadata) +
            "\r\n--$boundary\r\nContent-Disposition: form-data; name=\"file\"; filename=\"recording\"\r\n" +
            "Content-Type: application/octet-stream\r\n\r\n"
        ).encodeToByteArray()
    private val suffix = "\r\n--$boundary--\r\n".encodeToByteArray()

    override val contentType = ContentType.MultiPart.FormData.withParameter("boundary", boundary)
    override val contentLength = prefix.size + size + suffix.size

    override suspend fun writeTo(channel: ByteWriteChannel) {
        channel.writeFully(prefix)
        source.writeRange(0, size, channel)
        channel.writeFully(suffix)
    }
}

@Serializable
private class UploadSession(
    val id: String,
    val state: String,
    val fileSize: Long,
    val recordingId: String? = null,
    val partSize: Long = 0,
    val partCount: Int = 0,
    val parts: List<StoredPart> = emptyList(),
    val bulkImportId: String? = null,
) {
    fun checked(metadata: UploadMetadata, expectedId: String? = null): UploadSession {
        if (fileSize != metadata.fileSize || id.isBlank() || expectedId != null && id != expectedId) {
            throw ApiException(409, "upload_mismatch")
        }
        if (bulkImportId != metadata.bulkImportId) throw ApiException(409, "import_hold_mismatch")
        return this
    }
    fun receipt(): String = recordingId?.takeIf { state == "completed" && it.isNotBlank() }
        ?: throw ApiException(502, "invalid_upload_receipt")
}

@Serializable
private class StoredPart(val partNumber: Int, val size: Long)

@Serializable
private class PartBatch(val parts: List<SignedPart>)

@Serializable
private class SignedPart(
    val partNumber: Int,
    val method: String,
    val size: Long,
    val url: String,
    val headers: Map<String, String> = emptyMap(),
)
