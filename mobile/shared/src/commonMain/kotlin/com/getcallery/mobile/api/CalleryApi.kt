package com.getcallery.mobile.api

import io.ktor.client.HttpClient
import io.ktor.client.request.HttpRequestBuilder
import io.ktor.client.request.bearerAuth
import io.ktor.client.request.delete
import io.ktor.client.request.get
import io.ktor.client.request.parameter
import io.ktor.client.request.patch
import io.ktor.client.request.post
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The token provider is consulted per request, including between parts of long uploads. */
class CalleryApi(
    internal val client: HttpClient,
    origin: String,
    private val token: suspend () -> String,
) {
    val origin = normalizeOrigin(origin)
    private val baseUrl = "${this.origin}/api/v1"

    init {
        client.requireNoRedirects()
    }

    suspend fun capabilities(): Capabilities =
        client.get("$baseUrl/capabilities").readJson<Envelope<Capabilities>>().data

    suspend fun me(): Me = get("me")

    suspend fun recordings(
        page: Int = 1,
        limit: Int = 30,
        search: String? = null,
        archiveState: String = "active",
        isStarred: Boolean? = null,
        tags: List<String> = emptyList(),
        contactId: String? = null,
        startDate: String? = null,
        endDate: String? = null,
        source: String? = null,
        externalId: String? = null,
        sort: String? = null,
        needsTranscription: Boolean? = null,
    ): RecordingPage = get("recordings") {
        parameter("page", page)
        parameter("limit", limit)
        parameter("search", search)
        parameter("archiveState", archiveState)
        parameter("isStarred", isStarred)
        tags.forEach { parameter("tags", it) }
        parameter("contactId", contactId)
        parameter("startDate", startDate)
        parameter("endDate", endDate)
        parameter("source", source)
        parameter("externalId", externalId)
        parameter("sort", sort)
        parameter("needsTranscription", needsTranscription)
    }

    suspend fun search(
        query: String,
        page: Int = 1,
        pageSize: Int = 20,
        archiveState: String = "active",
        isStarred: Boolean? = null,
        tags: List<String> = emptyList(),
        contactId: String? = null,
        startDate: String? = null,
        endDate: String? = null,
        expectedMode: String? = null,
    ): RecordingPage = post("recordings/search") {
        jsonBody(SearchRequest(query, page, pageSize, archiveState, isStarred, tags, contactId, startDate, endDate, expectedMode))
    }

    suspend fun resolveContact(name: String): ContactResult =
        get("recordings/contacts/resolve") { parameter("name", name) }

    suspend fun recording(id: String): Recording = get("recordings/${pathId(id)}")

    suspend fun transcript(id: String, cursor: String? = null, revision: String? = null): TranscriptPage =
        get("recordings/${pathId(id)}/transcript") {
            parameter("cursor", cursor)
            parameter("revision", revision)
        }

    suspend fun context(
        id: String,
        segmentIndex: Int,
        offset: Int? = null,
        revision: String? = null,
    ): TranscriptContext = get("recordings/${pathId(id)}/transcript/context") {
        parameter("segmentIndex", segmentIndex)
        parameter("offset", offset)
        parameter("revision", revision)
    }

    suspend fun statuses(ids: List<String>): List<RecordingStatus> =
        ids.distinct().chunked(100).flatMap { chunk ->
            post<StatusBatch>("recordings/status") { jsonBody(mapOf("recordingIds" to chunk)) }.recordings
        }

    suspend fun download(id: String): DownloadLink =
        get<DownloadLink>("recordings/${pathId(id)}/download").also { checkStorageUrl(it.url) }

    suspend fun transcribe(id: String, acknowledgeProviderOutcome: Boolean = false,
                           provider: String? = null, model: String? = null,
                           replaceTranscriptEdits: Recording? = null): TranscriptionJob =
        post("recordings/${pathId(id)}/transcribe") {
            jsonBody(buildJsonObject {
                if (acknowledgeProviderOutcome) put("acknowledgeProviderOutcome", true)
                if (provider != null) put("provider", provider)
                if (model != null) put("model", model)
                replaceTranscriptEdits?.let {
                    require(it.id == id)
                    put("reprocess", true)
                    put("replaceTranscriptEdits", buildJsonObject {
                        put("expectedRevision", requireNotNull(it.transcriptRevision))
                        put("expectedVersion", it.transcriptVersion)
                    })
                }
            })
        }

    suspend fun upload(
        metadata: UploadMetadata,
        key: String,
        mode: String,
        source: UploadSource,
        sessionId: String? = null,
        onSession: suspend (String) -> Unit = {},
        onProgress: suspend (Long) -> Unit = {},
    ): String = uploadRecording(metadata, key, mode, source, sessionId, onSession, onProgress)

    suspend fun cancelUpload(id: String) {
        val credential = token()
        client.delete("$baseUrl/uploads/${pathId(id)}") { bearerAuth(credential) }.requireSuccess()
    }

    // Paths are built only by this module with fixed literals and checked IDs.
    internal suspend inline fun <reified T> patch(
        path: String,
        crossinline configure: HttpRequestBuilder.() -> Unit,
    ): T {
        val credential = token()
        return client.patch("$baseUrl/$path") {
            bearerAuth(credential)
            configure()
        }.readJson<Envelope<T>>().data
    }

    internal suspend inline fun <reified T> delete(
        path: String,
        crossinline configure: HttpRequestBuilder.() -> Unit = {},
    ): T {
        val credential = token()
        return client.delete("$baseUrl/$path") {
            bearerAuth(credential)
            configure()
        }.readJson<Envelope<T>>().data
    }

    internal suspend inline fun <reified T> get(
        path: String,
        crossinline configure: HttpRequestBuilder.() -> Unit = {},
    ): T {
        val credential = token()
        return client.get("$baseUrl/$path") {
            bearerAuth(credential)
            configure()
        }.readJson<Envelope<T>>().data
    }

    internal suspend inline fun <reified T> post(
        path: String,
        crossinline configure: HttpRequestBuilder.() -> Unit,
    ): T {
        val credential = token()
        return client.post("$baseUrl/$path") {
            bearerAuth(credential)
            configure()
        }.readJson<Envelope<T>>().data
    }
}

internal fun pathId(value: String): String {
    require(value.matches(Regex("[a-zA-Z0-9_-]{1,128}"))) { "Invalid identifier." }
    return value
}

@Serializable
internal class Envelope<T>(val data: T)

@Serializable
private class StatusBatch(val recordings: List<RecordingStatus>)

@Serializable
private class SearchRequest(
    val query: String,
    val page: Int,
    val pageSize: Int,
    val archiveState: String,
    val isStarred: Boolean?,
    val tags: List<String>,
    val contactId: String?,
    val startDate: String?,
    val endDate: String?,
    val expectedMode: String?,
)
