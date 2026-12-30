package com.getcallery.mobile.api

import io.ktor.client.request.parameter
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

@Serializable
data class DirectoryContact(
    val id: String, val name: String, val phoneNumbers: List<String> = emptyList(),
    val company: String? = null, val jobTitle: String? = null, val email: String? = null,
    val totalRecordings: Int = 0, val lastRecordingAt: String? = null,
)

@Serializable
data class SharedPhone(val phoneNumber: String, val names: List<String>)

@Serializable
data class ContactSync(
    val connected: Boolean, val status: String, val lastSyncedAt: String? = null,
    val lastImportedCount: Int = 0, val duplicatePhoneIssueCount: Int = 0,
    val duplicatePhoneIssues: List<SharedPhone> = emptyList(),
)

@Serializable
data class Directory(val contacts: List<DirectoryContact>, val totalCount: Int, val sync: ContactSync)

@Serializable
data class FileNode(
    val id: String, val name: String, val type: String, val recordingId: String? = null,
    val size: String? = null, val lastModified: String,
)

@Serializable
data class Folder(val items: List<FileNode>, val nextCursor: String? = null, val folderExists: Boolean = true)

@Serializable
data class Notice(
    val id: String, val type: String, val title: String, val message: String, val isRead: Boolean,
    val createdAt: String, val link: String? = null,
)

@Serializable
data class Inbox(val notifications: List<Notice>, val unreadCount: Int, val nextCursor: String? = null)

@Serializable
data class ProcessOptions(
    val autoTranscribe: Boolean, val defaultProvider: String? = null,
    val defaultModel: String? = null, val longRecordingProvider: String = "none",
)

/** Preserve an inherited server default and a saved long-call choice when toggling automatic transcription. */
fun ProcessOptions.changes(auto: Boolean, primary: String?, initialPrimary: String?, fallback: String) =
    buildJsonObject {
        putJsonObject("transcriptionSettings") {
            if (auto != autoTranscribe) put("autoTranscribe", auto)
            if (primary != initialPrimary && primary != null) {
                put("defaultProvider", primary)
                // A custom model belongs to the old provider. Empty selects the new provider's default.
                if (!defaultModel.isNullOrBlank()) put("defaultModel", "")
            }
            if (fallback != longRecordingProvider) put("longRecordingProvider", fallback)
        }
    }

@Serializable
data class Preferences(
    val email: String, val firstName: String = "", val lastName: String = "", val phoneNumber: String = "",
    val activityDigest: String = "off", val company: Boolean, val processing: ProcessOptions, val retention: String,
)

@Serializable
class ArchivePart(val url: String? = null, val expiresAt: String)

@Serializable
class PreviousArchive(val id: String, val createdAt: String, val parts: List<ArchivePart>)

@Serializable
class ArchiveJob(
    val id: String, val status: String, val progress: Double, val missingAudio: Int = 0,
    val parts: List<ArchivePart>, val createdAt: String, val retryAvailable: Boolean = false,
    val previousArchive: PreviousArchive? = null, val retryUnavailableReason: String? = null,
    val error: String? = null,
)

/** Resolve only the requested archive after a system picker outlives a short-lived URL. */
fun ArchiveJob.partUrl(archiveId: String, index: Int): String? {
    val selected = when (archiveId) {
        id -> parts
        previousArchive?.id -> previousArchive.parts
        else -> return null
    }
    return selected.getOrNull(index)?.url?.takeIf(String::isNotBlank)
}

@Serializable private class Providers(val providers: List<Provider>)
@Serializable private class ArchiveResponse(val job: ArchiveJob? = null)
@Serializable private class Done(val success: Boolean)

@Serializable
data class Dashboard(val totalRecordings: Int, val newThisMonth: Int, val unknownCallers: Int, val avgDuration: Long)

suspend fun CalleryApi.dashboard(): Dashboard = get("dashboard")

suspend fun CalleryApi.providers(): List<Provider> = get<Providers>("providers").providers
suspend fun CalleryApi.preferences(): Preferences = get("preferences")
suspend fun CalleryApi.updatePreferences(changes: JsonObject): Preferences =
    post("preferences") { jsonBody(changes) }

suspend fun CalleryApi.directory(term: String, skip: Int = 0): Directory = get("contacts") {
    parameter("search", term.trim().takeIf { it.isNotEmpty() })
    parameter("skip", skip)
    parameter("limit", 40)
}

suspend fun CalleryApi.syncContacts(disconnect: Boolean = false) {
    post<Done>(if (disconnect) "contacts/disconnect" else "contacts/sync") { jsonBody(buildJsonObject {}) }
}

suspend fun CalleryApi.files(folders: List<String>, cursor: String? = null): Folder = get("files") {
    folders.forEach { parameter("folder", it) }
    parameter("cursor", cursor)
}

suspend fun CalleryApi.inbox(cursor: String? = null): Inbox = get("notifications") { parameter("cursor", cursor) }
suspend fun CalleryApi.markRead(id: String? = null) {
    post<Done>("notifications/read") { jsonBody(buildJsonObject {
        if (id == null) put("all", true) else put("id", id)
    }) }
}
suspend fun CalleryApi.clearInbox() {
    post<Done>("notifications/clear") { jsonBody(buildJsonObject { put("confirm", true) }) }
}

suspend fun CalleryApi.exportStatus(): ArchiveJob? = get<ArchiveResponse>("exports").job?.also { job ->
    (job.parts + job.previousArchive?.parts.orEmpty()).forEach { part ->
        part.url?.takeIf(String::isNotBlank)?.let(::checkStorageUrl)
    }
}

suspend fun CalleryApi.requestExport(retryId: String? = null) {
    post<Done>("exports") { jsonBody(buildJsonObject { if (retryId != null) put("jobId", retryId) }) }
}
