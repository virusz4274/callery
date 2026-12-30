package com.getcallery.mobile.ui

import com.getcallery.mobile.api.CalleryApi
import com.getcallery.mobile.api.RecordingPage
import kotlinx.serialization.Serializable

@Serializable
data class SavedView(val name: String, val query: LibraryQuery)

@Serializable
data class LibraryQuery(
    val term: String = "",
    val byMeaning: Boolean = false,
    val starred: Boolean = false,
    val archived: Boolean = false,
    val contact: String? = null,
    val contactName: String? = null,
    val tags: List<String> = emptyList(),
    val startDate: String? = null,
    val endDate: String? = null,
    val all: Boolean = false,
    val sort: String = "newest",
    val needsTranscription: Boolean = false,
) {
    val archiveState get() = if (all) "all" else if (archived) "archived" else "active"

    suspend fun fetch(api: CalleryApi, previous: RecordingPage? = null): RecordingPage {
        val page = previous?.page?.plus(1) ?: 1
        val star = true.takeIf { starred }
        val query = term.trim()
        val next = if (byMeaning && query.isNotEmpty()) {
            api.search(query, page, archiveState = archiveState, isStarred = star, contactId = contact,
                tags = tags, startDate = startDate, endDate = endDate, expectedMode = previous?.mode)
        } else api.recordings(page, search = query.ifEmpty { null }, archiveState = archiveState,
            isStarred = star, contactId = contact, tags = tags, startDate = startDate, endDate = endDate,
            sort = sort.takeUnless { it == "newest" }, needsTranscription = true.takeIf { needsTranscription })
        return if (previous == null) next
        else next.copy(recordings = (previous.recordings + next.recordings).distinctBy { it.id })
    }
}
