package com.getcallery.mobile.api

import kotlinx.serialization.Serializable

@Serializable
private class OrganizationChange(
    val isStarred: Boolean?,
    val isArchived: Boolean?,
    val tags: List<String>?,
    val expectedTags: List<String>?,
)

/** Compare tags only when replacing them. Toggling a flag never sends a stale tag list. */
suspend fun CalleryApi.organize(
    current: Recording, isStarred: Boolean? = null, isArchived: Boolean? = null, tags: List<String>? = null,
): Recording = post("recordings/${pathId(current.id)}/organize") {
    jsonBody(OrganizationChange(isStarred, isArchived, tags, tags?.let { current.tags }))
}

@Serializable
class TranscriptEditor(val revision: String?, val version: Int, val originalTexts: Map<String, String>)

suspend fun CalleryApi.editor(id: String): TranscriptEditor = get("recordings/${pathId(id)}/editor")

@Serializable
private class Change(val index: Int, val text: String?, val reset: Boolean?)

@Serializable
private class Correction(
    val expectedRevision: String,
    val expectedVersion: Int,
    val changes: List<Change>,
    val speakerNames: Map<String, String>?,
)

/** Use the version the user edited, even if a newer detail has since loaded. */
suspend fun CalleryApi.correct(
    original: Recording, index: Int, text: String? = null, reset: Boolean = false, speakerName: String? = null,
): Recording {
    val segment = requireNotNull(original.transcript)[index]
    require(!reset || text == null)
    val changes = if (text == null && !reset) emptyList() else listOf(Change(index, text, true.takeIf { reset }))
    val names = speakerName?.let { mapOf(requireNotNull(segment.speakerId) to it) }
    val correction = Correction(requireNotNull(original.transcriptRevision), original.transcriptVersion, changes, names)
    return post("recordings/${pathId(original.id)}/transcript") { jsonBody(correction) }
}

enum class RefreshMode { Search, All, Resume }

@Serializable
private class RefreshResult(val message: String)

suspend fun CalleryApi.refreshTranscript(recording: Recording, mode: RefreshMode) {
    val revision = requireNotNull(recording.transcriptRevision)
    post<RefreshResult>("recordings/${pathId(recording.id)}/transcript/refresh") {
        jsonBody(mapOf("expectedRevision" to revision, "mode" to mode.name.lowercase()))
    }
}

@Serializable
class ShareLink(
    val id: String,
    val url: String,
    val createdAt: String,
    val expiresAt: String,
    val revokedAt: String? = null,
    val status: String,
)

@Serializable
private class Shares(val shares: List<ShareLink>)

suspend fun CalleryApi.shares(id: String): List<ShareLink> =
    get<Shares>("recordings/${pathId(id)}/shares").shares

suspend fun CalleryApi.createShare(id: String, expiresAt: String): ShareLink =
    post("recordings/${pathId(id)}/shares") { jsonBody(mapOf("expiresAt" to expiresAt)) }

@Serializable
private class Revocation(val revoked: Boolean)

suspend fun CalleryApi.revokeShare(id: String, shareId: String) {
    check(delete<Revocation>("recordings/${pathId(id)}/shares/${pathId(shareId)}").revoked)
}

@Serializable
class Deletion(val id: String, val state: String)

suspend fun CalleryApi.deleteRecording(id: String): Deletion = delete("recordings/${pathId(id)}")

/** Search returns a content revision plus the speaker-edit version for indexed
 * passages. Keyword fallback has no revision, so check the live text at its anchor. */
fun Recording.matchesTranscript(match: SearchMatch): Boolean {
    val text = transcript?.getOrNull(match.segmentIndex)?.text ?: return false
    if (match.transcriptRevision.isNotEmpty()) {
        val revision = transcriptRevision ?: return true // Older servers validate via the context endpoint.
        return match.transcriptRevision == if (transcriptVersion == 0) revision else "$revision.$transcriptVersion"
    }
    if (match.text.isEmpty()) return false
    val offset = match.offset ?: return match.text in text
    if (offset !in text.indices) return false
    val start = text.lastIndexOf(match.text, startIndex = offset)
    return start >= 0 && offset - start < match.text.length
}

/** Match the web reader's timing rules without allocating a table for every playback tick. */
fun List<TranscriptSegment>.activePassage(seconds: Double, duration: Double? = null): Int {
    if (!seconds.isFinite() || seconds < 0) return -1
    val last = duration?.takeIf { it.isFinite() && it >= 0 }
    var next = last
    var latest = -1.0
    var active = -1
    for (index in indices.reversed()) {
        val row = this[index]
        val start = row.start?.takeIf { it.isFinite() && it >= 0 } ?: continue
        val end = row.end?.takeIf { it.isFinite() && it > start } ?: next?.takeIf { it > start } ?: last
        if (start <= seconds && start > latest && (end == null || seconds < end)) {
            latest = start
            active = index
        }
        next = start
    }
    return active
}

data class TranscriptHit(val index: Int, val start: Int, val end: Int)

fun List<TranscriptSegment>.findInTranscript(query: String): List<TranscriptHit> {
    val term = query.trim()
    if (term.isEmpty()) return emptyList()
    return buildList {
        this@findInTranscript.forEachIndexed { index, part ->
            var start = part.text.indexOf(term, ignoreCase = true)
            while (start >= 0) {
                val end = start + term.length
                add(TranscriptHit(index, start, end))
                start = part.text.indexOf(term, end, ignoreCase = true)
            }
        }
    }
}

/** Detail includes complete segments. Preserve the server indices for corrections and search anchors. */
fun Recording.passages(transliterated: Boolean): List<TranscriptSegment> {
    val labels = mutableMapOf<String, String>()
    return transcript.orEmpty().mapIndexed { index, segment ->
        val speaker = segment.speakerId?.takeIf { it.isNotBlank() }
        val label = if (speaker == null) "Unknown speaker" else labels.getOrPut(speaker) {
            speakerNames[speaker]?.takeIf { it.isNotBlank() } ?: "Speaker ${labels.size + 1}"
        }
        val text = if (transliterated) segment.transliteratedText?.takeIf { it.isNotBlank() } else null
        segment.copy(segmentIndex = index, speakerLabel = label, text = text ?: segment.text)
    }
}
