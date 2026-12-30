package com.getcallery.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

@Composable
internal fun ContactsScreen(model: AccountState) {
    var search by rememberSaveable { mutableStateOf("") }
    val scroll = rememberLazyListState()
    val person = model.contact
    if (person != null) {
        ContactDetail(model, person)
        return
    }
    var page by remember { mutableStateOf<Directory?>(null) }
    var reload by remember { mutableIntStateOf(0) }
    var skip by remember(search) { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val limited = "contacts:read" !in model.me.scopes
    fun refresh() { skip = 0; reload++ }
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateFlow.collectAsState()
    val resumed = lifecycle.isAtLeast(Lifecycle.State.RESUMED)
    LaunchedEffect(search) { page = null; scroll.scrollToItem(0) }
    LaunchedEffect(search, skip, reload, limited, resumed) {
        if (!resumed) {
            skip = 0
            return@LaunchedEffect
        }
        failed = false
        busy = true
        try {
            if (search.isNotBlank()) delay(350)
            if (limited) {
                if (search.isNotBlank()) {
                    val rows = model.api.resolveContact(search.trim()).contacts.map {
                        DirectoryContact(it.contactId, it.name, lastRecordingAt = it.lastRecordedAt)
                    }
                    page = Directory(rows, rows.size, ContactSync(false, "not_connected"))
                }
            } else {
                val next = model.api.directory(search, skip)
                page = if (skip == 0) next else next.copy(contacts = (page?.contacts.orEmpty() + next.contacts).distinctBy { it.id })
            }
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) { failed = true; model.report(e) }
        finally { busy = false }
    }
    LaunchedEffect(page?.sync?.status, resumed, busy, failed) {
        if (resumed && !busy && !failed && page?.sync?.status == "syncing") {
            delay(4000)
            refresh()
        }
    }
    Column {
        Heading("Contacts") { Action(Icons.Rounded.Refresh, "Refresh contacts", ::refresh, !busy) }
        OutlinedTextField(search, { search = it.take(200) }, modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp),
            shape = cardShape, singleLine = true, leadingIcon = { Icon(Icons.Rounded.Search, null) },
            placeholder = { Text(if (limited) "Search linked names" else "Search contacts") },
            trailingIcon = { if (search.isNotEmpty()) Action(Icons.Rounded.Clear, "Clear search", { search = "" }) },
            colors = OutlinedTextFieldDefaults.colors(unfocusedBorderColor = colors.outlineVariant))
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth().height(2.dp))
        LazyColumn(state = scroll, contentPadding = PaddingValues(bottom = 24.dp)) {
            if (limited && search.isBlank()) item { Access(model, "contacts:read") {} }
            if (failed) item { LineItem(Icons.Rounded.CloudOff, "Retry loading contacts", onClick = { reload++ }) }
            val data = page ?: return@LazyColumn
            if (!limited && search.isBlank()) item { GoogleContacts(model, data.sync, ::refresh) }
            if (data.contacts.isEmpty() && !busy) item {
                Empty(Icons.Rounded.People, if (search.isBlank()) "No contacts yet" else "No matches",
                    if (search.isBlank()) "Connect Google Contacts to find recordings by name." else "Try a different name.")
            } else item { Label("${data.totalCount} contacts") }
            items(data.contacts, key = { it.id }) { row ->
                LineItem(Icons.Rounded.Person, row.name, listOfNotNull(row.company, row.phoneNumbers.firstOrNull(),
                    if (limited) row.lastRecordingAt?.let(::dateLabel) else "${row.totalRecordings} calls").joinToString("  ·  "),
                    { model.contact = row })
            }
            if (data.contacts.size < data.totalCount) item {
                TextButton({ skip = data.contacts.size }, Modifier.fillMaxWidth(), enabled = !busy) { Text("Show more contacts") }
            }
        }
    }
}

@Composable
private fun GoogleContacts(model: AccountState, sync: ContactSync, reload: () -> Unit) {
    val context = LocalContext.current
    var confirm by remember { mutableStateOf(false) }
    var working by remember { mutableStateOf(false) }
    var issues by remember { mutableStateOf(false) }
    fun update(disconnect: Boolean) {
        working = true
        model.run {
            try {
                model.api.syncContacts(disconnect)
                model.messages.tryEmit(if (disconnect) "Google disconnected. Contacts kept." else "Contacts updated.")
            } finally { working = false; reload() }
        }
    }
    if (confirm) Confirm("Disconnect Google?", "Your synced contacts stay in Callery. Future syncs stop until you connect again.",
        "Disconnect", { confirm = false }) { confirm = false; update(true) }
    Surface(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 14.dp), color = colors.surfaceVariant, shape = cardShape) {
        Column(Modifier.padding(start = 16.dp, end = 16.dp, top = 16.dp, bottom = 4.dp)) {
            Text("Google Contacts", fontWeight = FontWeight.SemiBold)
            Caption(when {
                working || sync.status == "syncing" -> "Syncing contacts…"
                !sync.connected -> "Link your address book to match callers."
                sync.status == "failed" -> "Sync failed. Try again or reconnect Google."
                sync.lastSyncedAt != null -> "${sync.lastImportedCount} imported  ·  ${dateLabel(sync.lastSyncedAt!!)}"
                else -> "Connected"
            })
            if (sync.duplicatePhoneIssueCount > 0) {
                TextButton({ issues = !issues }) { Text("${sync.duplicatePhoneIssueCount} shared numbers to review") }
                if (issues) {
                    sync.duplicatePhoneIssues.forEach { Caption("${it.phoneNumber}  ·  ${it.names.joinToString()}") }
                    Caption("Correct shared numbers in Google Contacts and sync again.")
                }
            }
            Row {
                when {
                    "contacts:sync" !in model.me.scopes -> TextButton({ model.reviewPermissions(context) }) { Text("Review permissions") }
                    !sync.connected -> TextButton({ model.openApproval(context, "google-contacts") }) { Text("Connect Google") }
                    else -> {
                        TextButton({ update(false) }, enabled = !working && sync.status != "syncing") { Text("Sync now") }
                        TextButton({ confirm = true }, enabled = !working) { Text("Disconnect") }
                    }
                }
            }
        }
    }
}

@Composable
private fun ContactDetail(model: AccountState, person: DirectoryContact) {
    val status by model.status.collectAsStateWithLifecycle()
    var page by remember { mutableIntStateOf(1) }
    var data by remember { mutableStateOf<RecordingPage?>(null) }
    var failed by remember { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(page, retry) {
        failed = false
        try {
            val next = model.api.recordings(contactId = person.id, archiveState = "all", page = page)
            data = next.copy(recordings = (data?.recordings.orEmpty() + next.recordings).distinctBy { it.id })
        } catch (e: Exception) { failed = true; model.report(e) }
    }
    BackTitle("Contact", model::back)
    LazyColumn(contentPadding = PaddingValues(bottom = 20.dp)) {
        item {
            Heading(person.name)
            listOfNotNull(person.jobTitle, person.company).takeIf { it.isNotEmpty() }?.let {
                Caption(it.joinToString("  ·  "), Modifier.padding(horizontal = 22.dp))
            }
            person.phoneNumbers.forEach { LineItem(Icons.Rounded.Phone, it) }
            person.email?.takeIf { it.isNotBlank() }?.let { LineItem(Icons.Rounded.Email, it) }
            person.lastRecordingAt?.let { LineItem(Icons.Rounded.History, "Last call", dateLabel(it)) }
            LineItem(Icons.Rounded.Search, "Search this person’s calls", onClick = {
                model.filter(LibraryQuery(contact = person.id, contactName = person.name, all = true))
                model.navigate(Tab.Library, true)
            })
            HorizontalDivider()
            if (data != null) Label("Call history  ·  ${data?.totalCount}")
            if (failed) TextButton({ retry++ }) { Text("Retry") }
            else if (data?.page != page) LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        items(data?.recordings.orEmpty(), key = { it.id }) { call ->
            CallRow(model, call, status.files.any { it.recordingId == call.id })
        }
        if (data?.hasMore == true && data?.page == page) item {
            TextButton({ page++ }, Modifier.fillMaxWidth()) { Text("Show more recordings") }
        }
    }
}
