package com.getcallery.mobile

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal class RecordingDetail(val model: AccountState, val initial: Recording) {
    var recording by mutableStateOf(initial)
        private set
    val local = initial.id.startsWith("local:")
    var loading by mutableStateOf(false)
        private set
    var submitting by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    private var loaded by mutableStateOf(false)
    private var pending by mutableStateOf(false)
    val busy get() = submitting || loading
    val canEdit get() = !local && "recordings:edit" in model.me.scopes
    val canShare get() = !local && !model.me.company && "recordings:share" in model.me.scopes &&
        "recordings:download" in model.me.scopes
    val canTranscribe get() = !local && model.me.processing.mode != "off" && "recordings:transcribe" in model.me.scopes
    val ready get() = loaded && !busy && error == null
    val status get() = recording.processingStatus ?: recording.processing?.processingStatus
    val running get() = pending || status?.state == "running" || recording.transcriptionStatus == "processing" ||
        recording.processing?.state in listOf("pending", "running", "submitted")
    val editableTranscript get() = canEdit && !running && recording.transcriptRevision != null &&
        recording.transcriptionStatus == "completed"

    suspend fun reload() {
        if (busy || local) return
        loading = true
        try {
            val latest = model.api.recording(initial.id)
            val wasRunning = running
            recording = latest
            pending = false
            loaded = true
            error = null
            if (wasRunning && !running) {
                model.load()
                model.refreshAccount()
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is ApiException && e.status == 401) model.report(e)
            error = if (e is ApiException && e.status == 404) "This recording is no longer available."
                else "Couldn’t refresh this recording. Tap to try again."
        } finally { loading = false }
    }

    fun save(updated: Recording) {
        recording = updated
        model.load()
    }

    fun queued() {
        pending = true
        model.messages.tryEmit("Processing requested.")
    }

    // Writes belong to this account even if the detail screen closes mid-request.
    fun submit(block: suspend () -> Unit) {
        if (!ready) return
        submitting = true
        model.run {
            try { block() }
            catch (e: ApiException) {
                when {
                    e.code == "processing_review_required" -> model.messages.tryEmit("Ask your administrator to review this job.")
                    e.code == "batch_approval_required" -> model.messages.tryEmit("This call belongs to an import. Review its batch in Transcribe.")
                    e.code == "transcription_blocked" -> model.messages.tryEmit("Transcription unavailable. Check your provider, limits and account settings.")
                    e.status == 409 -> model.messages.tryEmit("Recording changed or busy. Refresh before trying again.")
                    e.status == 413 -> model.messages.tryEmit("This change is too large to save.")
                    e.status == 400 || e.status == 422 -> model.messages.tryEmit("Callery couldn’t accept these options. Review your changes.")
                    else -> throw e
                }
            } finally { submitting = false }
        }
    }
}

@Composable
internal fun RecordingScreen(
    model: AccountState, initial: Recording, savingRecording: Boolean, saveRecording: (RecordingFileRequest) -> Unit,
) {
    val detail = remember(model, initial.id) { RecordingDetail(model, initial) }
    val call = detail.recording
    val player = model.player
    val current = player.item?.id == call.id
    val list = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val scrolled by remember { derivedStateOf { list.firstVisibleItemIndex > 0 || list.firstVisibleItemScrollOffset > 400 } }
    var latin by remember { mutableStateOf(false) }
    var find by remember { mutableStateOf(false) }
    var selectedPassage by remember { mutableStateOf<TranscriptHit?>(null) }
    var editing by remember { mutableStateOf(false) }
    var editIndex by remember { mutableStateOf<Int?>(null) }
    var share by remember { mutableStateOf(false) }
    val canSwitch = remember(call) { call.transcript.orEmpty().any { !it.transliteratedText.isNullOrBlank() } }
    val parts = remember(call, latin) { call.passages(latin) }
    val playingIndex by remember(parts, current) {
        derivedStateOf {
            if (!current) -1 else {
                parts.activePassage(player.position / 1000.0, player.duration.takeIf { it > 0 }?.div(1000.0))
            }
        }
    }
    fun toggle() = if (current) player.toggle() else model.play(call)
    fun seek(ms: Long) = if (current) player.seek(ms) else model.play(call, ms)
    fun filter(query: LibraryQuery) {
        model.filter(query)
        model.navigate(Tab.Library, child = true)
    }

    LaunchedEffect(detail) { detail.reload() }
    LaunchedEffect(detail.running) {
        while (detail.running) {
            delay(12_000)
            detail.reload()
        }
    }
    BackHandler(find || editing) { if (find) find = false else editing = false }
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Action(Icons.AutoMirrored.Rounded.ArrowBack, "Back", { model.selected = null })
            Text(if (scrolled) call.title() else if (call.isArchived) "Archived" else "Recording",
                Modifier.weight(1f).clickable { scope.launch { list.animateScrollToItem(0) } },
                fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (scrolled) Action(if (current && player.playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                if (current && player.playing) "Pause" else "Play", ::toggle, !current || !player.loading)
            if (detail.canEdit) Action(if (call.isStarred) Icons.Rounded.Star else Icons.Rounded.StarBorder,
                if (call.isStarred) "Remove star" else "Star", {
                    detail.submit { detail.save(model.api.organize(call, isStarred = !call.isStarred)) }
                }, detail.ready)
            if (detail.canShare) Action(Icons.Rounded.Share, "Share links", { share = true })
            if (!detail.local) RecordingMenu(detail, parts, latin, savingRecording, saveRecording,
                { find = true }, { scope.launch { detail.reload() } })
        }
        if (detail.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (find) TranscriptFind(parts, list, { selectedPassage = it }) { find = false }
        LazyColumn(state = list, contentPadding = PaddingValues(bottom = 32.dp)) {
            // Keep the header as one row so search can jump directly to any transcript segment.
            item {
                Text(call.title(), Modifier.padding(horizontal = 22.dp, vertical = 4.dp),
                    fontSize = 26.sp, lineHeight = 32.sp, fontWeight = FontWeight.Bold)
                Caption(listOf(dateLabel(call.recordedAt), sizeLabel(call.fileSize)).filter { it.isNotBlank() }
                    .joinToString("  ·  "), Modifier.padding(horizontal = 22.dp, vertical = 6.dp))
                PlayerControls(if (current) player.position else 0L,
                    if (current && player.duration > 0) player.duration else (call.duration * 1000).toLong(),
                    current && player.playing, current && player.loading, player.speed, ::toggle, ::seek, player::setRate)
                if (detail.local) {
                    Caption("On this device", Modifier.padding(22.dp))
                    return@item
                }
                detail.error?.let { LineItem(Icons.Rounded.CloudOff, it, onClick = { scope.launch { detail.reload() } }) }
                call.contactId?.let { id ->
                    LineItem(Icons.Rounded.Person, "Calls with ${call.title()}", call.phoneNumber?.takeIf { it != call.title() },
                        onClick = { filter(LibraryQuery(contact = id, contactName = call.title())) })
                }
                if (call.tags.isNotEmpty()) Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 18.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    call.tags.forEach { tag -> AssistChip({ filter(LibraryQuery(tags = listOf(tag))) }, { Text(tag) }) }
                }
                if (initial.matches.isNotEmpty() && (call.transcript != null || detail.ready)) RecordingMatches(detail, list)
                call.summary?.takeIf { it.isNotBlank() }?.let {
                    Label("Summary")
                    Text(it, Modifier.padding(horizontal = 22.dp), lineHeight = 24.sp)
                }
                RecordingProcessingPanel(detail)
                if (parts.isNotEmpty()) {
                    Row(Modifier.fillMaxWidth().padding(start = 22.dp, end = 8.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text("Transcript", Modifier.weight(1f), fontWeight = FontWeight.SemiBold)
                        Action(Icons.Rounded.Search, "Find in transcript", { find = !find })
                        if (detail.editableTranscript) Action(if (editing) Icons.Rounded.Done else Icons.Rounded.Edit,
                            if (editing) "Finish editing" else "Edit transcript", { editing = !editing; latin = false })
                    }
                    if (canSwitch && !editing) Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 22.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        FilterChip(!latin, { latin = false }, { Text("Original") })
                        FilterChip(latin, { latin = true }, { Text("Transliterated") })
                    }
                    if (editing) Caption("Choose a passage to correct its text or name the speaker.", Modifier.padding(horizontal = 22.dp))
                }
            }
            itemsIndexed(parts) { index, part ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.weight(1f)) {
                        val hit = selectedPassage?.takeIf { find && index == it.index }
                        Passage(part, if (find) hit != null else index == playingIndex, hit) { model.play(call, it) }
                    }
                    if (editing && detail.editableTranscript) Action(Icons.Rounded.Edit, "Edit passage ${index + 1}",
                        { editIndex = index }, detail.ready)
                }
            }
        }
    }
    if (share && detail.canShare) RecordingShares(detail) { share = false }
    editIndex?.let { index -> CorrectPassage(detail, index) { editIndex = null } }
}

@Composable
private fun TranscriptFind(parts: List<TranscriptSegment>, list: LazyListState, select: (TranscriptHit?) -> Unit, close: () -> Unit) {
    var query by remember { mutableStateOf("") }
    val matches = remember(query, parts) { parts.findInTranscript(query) }
    var hit by remember(matches) { mutableIntStateOf(0) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    LaunchedEffect(matches, hit) {
        val passage = matches.getOrNull(hit)
        select(passage)
        if (passage != null) list.scrollToItem(passage.index + 1)
    }
    Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        OutlinedTextField(query, { query = it }, Modifier.weight(1f).focusRequester(focus),
            label = { Text("Find in transcript") }, singleLine = true)
        if (query.isNotBlank()) Caption(if (matches.isEmpty()) "  0" else "  ${hit + 1}/${matches.size}")
        Action(Icons.Rounded.KeyboardArrowUp, "Previous match", { hit = (hit - 1).mod(matches.size) }, matches.size > 1)
        Action(Icons.Rounded.KeyboardArrowDown, "Next match", { hit = (hit + 1) % matches.size }, matches.size > 1)
        Action(Icons.Rounded.Close, "Close find", close)
    }
}

@Composable
private fun RecordingMatches(detail: RecordingDetail, list: LazyListState) {
    val model = detail.model
    val call = detail.recording
    val scope = rememberCoroutineScope()
    Label("Search matches")
    val matches = detail.initial.matches.filter { call.matchesTranscript(it) }
    if (matches.size < detail.initial.matches.size) {
        Caption("This transcript has changed. Search again for updated matches.", Modifier.padding(horizontal = 22.dp))
    }
    matches.forEach { match ->
        Passage(TranscriptSegment(match.segmentIndex, match.text, start = match.start), true) { model.play(call, it) }
        if (match.segmentIndex in call.transcript.orEmpty().indices) {
            TextButton({
                scope.launch {
                    try {
                        if (call.transcriptRevision == null && match.transcriptRevision.isNotEmpty()) model.api.context(call.id, match.segmentIndex,
                            match.offset, match.transcriptRevision)
                        list.scrollToItem(match.segmentIndex + 1)
                    } catch (failure: ApiException) {
                        if (failure.status == 409) model.messages.tryEmit("Transcript changed. Refresh your search.")
                        else model.report(failure)
                    } catch (failure: Exception) { model.report(failure) }
                }
            }, Modifier.padding(start = 14.dp)) { Text("Show in transcript") }
        }
    }
}
