package com.getcallery.mobile

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.getcallery.mobile.api.*
import com.getcallery.mobile.sync.*
import com.getcallery.mobile.ui.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LibraryScreen(model: AccountState, status: BackupStatus, scroll: LazyListState) {
    val query = model.query
    var text by remember { mutableStateOf(query.term) }
    val focus = LocalFocusManager.current
    val list = model.results
    val isHome = query == LibraryQuery()
    val error = model.libraryError
    val local = remember(status.files) { status.files.mapNotNull { it.recordingId }.toSet() }
    var people by remember { mutableStateOf<List<ContactMatch>>(emptyList()) }
    var lookup by remember { mutableStateOf(false) }
    var filters by remember { mutableStateOf(false) }
    var views by remember { mutableStateOf(false) }
    var indexing by remember { mutableStateOf(false) }
    if (filters) LibraryFilters(query, { filters = false }) { filters = false; model.filter(it) }
    if (views) ViewPicker(model, { views = false })
    if (indexing) IndexingDialog(model) { indexing = false }
    LaunchedEffect(query.term) { if (text.trim() != model.query.term) text = query.term }
    LaunchedEffect(text) {
        if (text.trim() != query.term) {
            delay(450)
            model.filter(model.query.copy(term = text.trim(), byMeaning = model.query.byMeaning && text.isNotBlank()))
        }
    }
    LaunchedEffect(lookup, query.term) {
        people = emptyList()
        if (lookup && query.term.isNotBlank()) {
            try {
                people = model.api.resolveContact(query.term).contacts
                if (people.isEmpty()) model.messages.tryEmit("No matching people.")
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { model.report(e) }
        }
    }
    Column {
        Heading("Recordings") {
            Action(Icons.Rounded.Folder, "Browse files", { model.navigate(Tab.Files, true) })
            Action(Icons.Rounded.Bookmarks, "Saved views", { views = true })
            Action(Icons.Rounded.Refresh, "Refresh recordings", { model.load() }, !model.loading)
        }
        OutlinedTextField(text, { text = it.take(200) }, modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp),
            placeholder = { Text("Search calls and transcripts", maxLines = 1, overflow = TextOverflow.Ellipsis) },
            leadingIcon = { Icon(Icons.Rounded.Search, null) },
            trailingIcon = { if (text.isNotEmpty()) Action(Icons.Rounded.Clear, "Clear search", {
                text = ""; lookup = false; model.filter(query.copy(term = "", byMeaning = false))
            }) }, singleLine = true, shape = cardShape, keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
            keyboardActions = KeyboardActions(onSearch = {
                focus.clearFocus()
                model.filter(query.copy(term = text.trim(), byMeaning = query.byMeaning && text.isNotBlank()))
            }), colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = colors.outlineVariant))
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 18.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(query.startDate != null || query.endDate != null || query.sort != "newest" || query.all || query.needsTranscription,
                { filters = true }, { Text("Filters") }, leadingIcon = { Icon(Icons.Rounded.Tune, null, Modifier.size(17.dp)) })
            if (!isHome) Action(Icons.Rounded.FilterAltOff, "Reset filters", { model.filter(LibraryQuery()); lookup = false })
            if (query.term.isNotEmpty()) {
                FilterChip(query.byMeaning, { model.filter(query.copy(byMeaning = !query.byMeaning, sort = "newest", needsTranscription = false)) }, { Text("By meaning") })
                FilterChip(lookup, { lookup = !lookup }, { Text("People") })
            }
            query.contactName?.let {
                InputChip(true, { model.filter(query.copy(contact = null, contactName = null)) },
                    { Text(it) }, trailingIcon = { Icon(Icons.Rounded.Close, "Remove person", Modifier.size(16.dp)) })
            }
            query.tags.forEach {
                InputChip(true, { model.filter(query.copy(tags = query.tags - it)) },
                    { Text(it) }, trailingIcon = { Icon(Icons.Rounded.Close, "Remove tag", Modifier.size(16.dp)) })
            }
            FilterChip(query.starred, { model.filter(query.copy(starred = !query.starred)) }, { Text("Starred") },
                leadingIcon = { Icon(Icons.Rounded.Star, null, Modifier.size(17.dp)) })
            FilterChip(query.archived, { model.filter(query.copy(archived = !query.archived, all = false)) }, { Text("Archived") },
                leadingIcon = { Icon(Icons.Rounded.Archive, null, Modifier.size(17.dp)) })
            if (!query.byMeaning && "recordings:transcribe" in model.me.scopes)
                AssistChip({ indexing = true }, { Text("Index") })
        }
        if (model.loading) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
        LazyColumn(Modifier.fillMaxSize(), state = scroll, contentPadding = PaddingValues(bottom = 22.dp)) {
            if (query.byMeaning && "recordings:transcribe" in model.me.scopes) item {
                TextButton({ indexing = true }, Modifier.padding(horizontal = 12.dp)) { Text("Index saved transcripts") }
            }
            if (lookup) items(people) { person ->
                LineItem(Icons.Rounded.Person, person.name, dateLabel(person.lastRecordedAt), {
                    lookup = false
                    model.filter(LibraryQuery(contact = person.contactId, contactName = person.name))
                })
            }
            if (error != null) item {
                LineItem(Icons.Rounded.CloudOff, error, onClick = { model.load() }) {
                    TextButton({ model.load() }) { Text("Retry") }
                }
            }
            if (list == null) return@LazyColumn
            if (list.recordings.isEmpty() && error == null && !model.loading) item {
                if (isHome) Empty(Icons.Rounded.Headphones, "No recordings yet",
                    "Uploaded calls will appear here. You can back up one file or choose a folder for new calls.",
                    if ("recordings:upload" in model.me.scopes) "Open backup" else null) { model.navigate(Tab.Backup, true) }
                else Empty(Icons.Rounded.SearchOff, "No matches", "Try fewer words or clear your filters.",
                    "Clear filters") { model.filter(LibraryQuery()) }
            } else item {
                val description = when (list.mode) {
                    "vector" -> "By meaning"
                    "fallback" -> "Keyword results · Search by meaning unavailable"
                    else -> if (isHome) "Recent calls" else "Matching calls"
                }
                Label("$description  ·  ${list.totalCount}")
                list.coverage?.let { Caption("${it.ready} of ${it.total} calls indexed", Modifier.padding(horizontal = 22.dp)) }
            }
            items(list.recordings, key = { it.id }) { call ->
                CallRow(model, call, call.id in local) {
                    if ("recordings:edit" in model.me.scopes) QuickActions(model, call)
                }
            }
            if (list.hasMore) item {
                TextButton({ model.load(more = true) }, Modifier.fillMaxWidth(), enabled = !model.loading) {
                    Text("Show more recordings")
                }
            }
        }
    }
}

@Composable
private fun QuickActions(model: AccountState, call: Recording) {
    var menu by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    fun change(star: Boolean) {
        menu = false
        busy = true
        model.run {
            try {
                if (star) model.api.organize(call, isStarred = !call.isStarred)
                else model.api.organize(call, isArchived = !call.isArchived)
                model.load()
                if (!star) model.messages.tryEmit(if (call.isArchived) "Restored to active calls" else "Moved to archived calls")
            } finally { busy = false }
        }
    }
    Box {
        Action(Icons.Rounded.MoreVert, "Actions for ${call.title()}", { menu = true }, !busy)
        DropdownMenu(menu, { menu = false }) {
            DropdownMenuItem(text = { Text(if (call.isStarred) "Remove star" else "Star") }, onClick = { change(true) })
            DropdownMenuItem(text = { Text(if (call.isArchived) "Unarchive" else "Archive") }, onClick = { change(false) })
        }
    }
}
