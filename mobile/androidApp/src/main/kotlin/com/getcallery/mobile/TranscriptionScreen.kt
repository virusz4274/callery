package com.getcallery.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.PlaylistAdd
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

private data class DraftSelection(val calls: List<BatchCall>, val providers: List<Provider>, val editing: TranscriptionBatch? = null)

private data class BatchConfirmation(
    val title: String, val description: String, val button: String, val perform: suspend () -> Unit,
)

private fun dateTitle(date: String?) = date ?: "Recording date unavailable"

private fun estimate(calls: List<BatchCall>, provider: Provider): String =
    if (calls.any { it.duration <= 0 }) "Some durations are unknown. Usage may vary."
    else "%.2f weighted min".format(calls.weightedSeconds(provider) / 60)

@Composable
internal fun TranscriptionScreen(model: AccountState) {
    val canRead = "recordings:read" in model.me.scopes
    val canProcess = "recordings:transcribe" in model.me.scopes
    val backup by model.status.collectAsStateWithLifecycle()
    var workspace by remember { mutableStateOf<TranscriptionWorkspace?>(null) }
    var showBatches by rememberSaveable { mutableStateOf(false) }
    var draft by remember { mutableStateOf<DraftSelection?>(null) }
    var confirm by remember { mutableStateOf<BatchConfirmation?>(null) }
    var loading by remember { mutableStateOf(false) }
    var writing by remember { mutableStateOf(false) }
    var failure by remember { mutableStateOf<String?>(null) }
    var stale by remember { mutableStateOf(false) }
    var revision by remember { mutableIntStateOf(0) }
    var next by remember { mutableStateOf<Boolean?>(null) }
    val busy = loading || writing

    fun refresh() {
        next = null
        revision++
    }
    LaunchedEffect(revision, canRead, backup.uploaded) {
        if (!canRead) return@LaunchedEffect
        loading = true
        failure = null
        stale = false
        val more = next
        next = null
        try {
            workspace = model.api.transcriptionWorkspace(workspace.takeIf { more != null }, more == true)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (e is ApiException && e.status == 401) model.report(e)
            failure = when {
                e is ApiException && e.status == 404 -> "Your server does not support the transcription workspace."
                e is ApiException && e.code == "workspace_changed" -> "Provider settings changed. Refresh to review current usage."
                else -> "Couldn’t load the current queue. Check your connection and refresh."
            }
        } finally { loading = false }
    }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(lifecycle, showBatches, busy, revision) {
        if (busy || !showBatches || failure != null) return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (workspace?.batches?.any { it.awaitsProgress } == true) {
                delay(15_000)
                val snapshot = workspace ?: break
                try {
                    val update = model.api.refreshProgress(snapshot)
                    if (workspace === snapshot) workspace = update
                    stale = false
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (error: Exception) {
                    if (error is ApiException && error.status == 401) model.report(error)
                    stale = true
                    break
                }
            }
        }
    }
    fun submit(block: suspend () -> Unit) {
        if (writing) return
        writing = true
        model.run {
            try {
                block()
                showBatches = true
            } catch (e: ApiException) {
                when (e.code) {
                    "batch_conflict" -> model.messages.tryEmit("The batch or its settings changed. Review the refreshed queue.")
                    "invalid_batch" -> model.messages.tryEmit("Check call length, file size and provider limits before trying again.")
                    "company_policy" -> model.messages.tryEmit("Your company manages the provider. Review the required settings.")
                    "quota_exceeded" -> model.messages.tryEmit("Check your remaining transcription allowance before retrying.")
                    else -> model.report(e)
                }
            } finally {
                writing = false
                refresh()
            }
        }
    }
    val current = workspace
    Column(Modifier.fillMaxSize()) {
        Heading("Transcription") {
            if (canRead) Action(Icons.Rounded.Refresh, "Refresh queue", ::refresh, !busy)
        }
        if (!canRead) {
            Empty(Icons.Rounded.Lock, "Workspace access needed", "Reconnect with permission to read recordings.")
            return@Column
        }
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        if (stale) Caption("Progress may be out of date. Refresh to check the queue.", Modifier.padding(horizontal = 22.dp))
        failure?.let { Text(it, Modifier.padding(horizontal = 22.dp, vertical = 8.dp), color = colors.error) }
        if (current == null) return@Column
        Row(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            FilterChip(!showBatches, { showBatches = false }, label = { Text("Waiting · ${current.waitingTotal}") })
            FilterChip(showBatches, { showBatches = true }, label = { Text("Batches · ${current.batchesTotal}") })
        }
        if (!canProcess) Caption("Reconnect with transcription permission to manage batches.", Modifier.padding(horizontal = 22.dp, vertical = 8.dp))
        val enabled = canProcess && !busy && failure == null
        key(showBatches) {
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 32.dp)) {
                if (!showBatches) {
                    item {
                        Column(Modifier.padding(horizontal = 22.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Caption("Imported calls wait here. Save a draft for one date, then review the provider and usage before starting.")
                            if ("recordings:upload" in model.me.scopes) UploadPicker(model, held = true)
                            if (backup.pending > 0) TextButton({ model.navigate(Tab.Backup, child = true) }) {
                                Text("${backup.pending} waiting for backup")
                            }
                        }
                    }
                    if (current.waiting.isEmpty()) item {
                        Empty(Icons.Rounded.History, "Nothing waiting", "Completed history uploads appear here, grouped by the date in the original filename.")
                    }
                    val groups = current.waiting.groupBy { it.dateKey }
                    groups.forEach { (date, calls) ->
                        item(key = dateTitle(date)) {
                            Surface(Modifier.padding(horizontal = 18.dp, vertical = 6.dp).fillMaxWidth(),
                                color = colors.surfaceVariant, shape = cardShape) {
                                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(dateTitle(date), fontWeight = FontWeight.Bold)
                                    Caption("${calls.size} loaded · ${clockLabel(calls.sumOf { it.duration }.toLong())}")
                                    calls.take(3).forEach { Caption(it.displayName, maxLines = 1) }
                                    if (calls.size > 3) Caption("+${calls.size - 3} more")
                                    if (canProcess) FilledTonalButton({ draft = DraftSelection(calls, current.providers) }, enabled = enabled) {
                                        Text("Choose calls")
                                    }
                                }
                            }
                        }
                    }
                } else {
                    if (current.batches.isEmpty()) item {
                        Empty(Icons.AutoMirrored.Rounded.PlaylistAdd, "No batches yet", "Choose calls in Waiting and save your first draft.", "View waiting", { showBatches = false })
                    }
                    items(current.batches, key = { it.id }) { batch ->
                        BatchCard(batch, current.providers, enabled, stale, edit = {
                            val extra = current.waiting.filter { it.dateKey == batch.dateKey }
                            draft = DraftSelection((batch.recordings + extra).distinctBy { it.id }, current.providers, batch)
                        }, change = { change ->
                            val description = when (change) {
                                BatchChange.Remove -> "Send the calls back to Waiting. Your recordings stay in Callery."
                                BatchChange.Pause -> "Calls already with a provider may finish and incur charges."
                                BatchChange.ExcludeDeleted -> "Remove ${batch.missing.size} unavailable calls from this batch."
                                BatchChange.AdoptPolicy -> "Use ${batch.requiredPolicy?.provider} · ${batch.requiredPolicy?.model} for unfinished calls. Review again before resuming."
                            }
                            val label = when (change) {
                                BatchChange.Remove -> "Remove draft"
                                BatchChange.Pause -> "Pause batch"
                                BatchChange.ExcludeDeleted -> "Exclude missing"
                                BatchChange.AdoptPolicy -> "Update provider"
                            }
                            confirm = BatchConfirmation(label, description, label) { model.api.changeBatch(batch, change) }
                        }, approve = { action, provider ->
                            val unknown = action == ProcessingAction.Retry && batch.failures.any { it.uncertain }
                            val unfinished = batch.unfinished
                            val audio = batch.audioForReview
                            val detail = buildString {
                                appendLine(batch.name)
                                appendLine("${provider.name} · ${batch.model} · ${provider.multiplier}×")
                                if (unfinished.isNotEmpty() && audio.isEmpty()) {
                                    append("The transcripts are saved. Only the remaining processing will resume. Audio will not be transcribed again.")
                                } else {
                                    appendLine("${audio.size} for transcription · ${estimate(audio, provider)} estimated")
                                    if (audio.size < unfinished.size) appendLine("${unfinished.size - audio.size} will reuse saved transcripts.")
                                    appendLine()
                                    append("Audio may be sent to the provider. Processing can use your plan or incur charges.")
                                }
                                if (action == ProcessingAction.Retry) append(" This retries all ${batch.failures.size} failed calls and may resume the remaining queue.")
                                if (unknown) append(" An earlier provider result is unknown. Retrying could charge you twice.")
                            }
                            confirm = BatchConfirmation("${action.name} batch?", detail, if (unknown) "Retry despite risk" else action.name) {
                                model.api.approveBatch(batch, action, provider, unknown)
                            }
                        })
                    }
                }
                if ((if (showBatches) current.batchesNextCursor else current.waitingNextCursor) != null) item {
                    TextButton({ next = showBatches; revision++ }, Modifier.fillMaxWidth(), enabled = !busy) { Text("Load more") }
                }
            }
        }
    }
    draft?.let { selection ->
        DraftEditor(selection, selection.providers, model.me.processing.provider, dismiss = { draft = null }) { name, calls, provider ->
            draft = null
            submit {
                model.api.saveDraft(name, calls, provider, selection.editing?.id)
                model.messages.tryEmit("Draft saved. Review it before starting.")
            }
        }
    }
    confirm?.let { decision ->
        Confirm(decision.title, decision.description, decision.button, { confirm = null }) {
            confirm = null
            submit(decision.perform)
        }
    }
}

@Composable
private fun DraftEditor(
    draft: DraftSelection, providers: List<Provider>, preferred: String?, dismiss: () -> Unit, save: (String, List<BatchCall>, Provider) -> Unit,
) {
    var name by remember { mutableStateOf(draft.editing?.name ?: dateTitle(draft.calls.firstOrNull()?.dateKey)) }
    var chosen by remember { mutableStateOf(draft.editing?.recordings?.map { it.id }?.toSet() ?: emptySet()) }
    val calls = draft.calls.filter { it.id in chosen }
    var selected by remember { mutableStateOf(draft.editing?.provider ?: providers.find { it.id == preferred }?.id ?: providers.firstOrNull()?.id) }
    val provider = providers.find { it.id == selected }
    val compatible = if (provider == null) emptyList() else draft.calls.filter { it.supports(provider) }
    val blocked = if (provider == null) 0 else calls.count { !it.supports(provider) }
    Dialog(onDismissRequest = dismiss) {
        Surface(shape = cardShape, color = colors.surface) {
            Column(Modifier.fillMaxWidth().fillMaxHeight(.9f).imePadding().padding(18.dp)) {
                Text(if (draft.editing == null) "New draft" else "Edit draft", style = MaterialTheme.typography.titleLarge)
                LazyColumn(Modifier.weight(1f).padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    item {
                        OutlinedTextField(name, { name = it.take(120) }, Modifier.fillMaxWidth(), singleLine = true,
                            label = { Text("Batch name") })
                    }
                    item { Text("Provider", Modifier.padding(top = 10.dp), fontWeight = FontWeight.Bold) }
                    if (providers.isEmpty()) item { Caption("No providers are available for your account.") }
                    items(providers) { option ->
                        Row(Modifier.fillMaxWidth().clickable { selected = option.id }.padding(vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            RadioButton(selected == option.id, null)
                            Column {
                                Text("${option.name} · ${option.multiplier}×")
                                Caption("${draft.calls.count { it.supports(option) }} compatible" +
                                    (option.maximumAudioSeconds?.let { " · ${clockLabel(it.toLong())} max" } ?: ""))
                            }
                        }
                    }
                    item {
                        Text("${draft.calls.size} available from this date", fontWeight = FontWeight.Bold)
                        if (provider != null && compatible.size < draft.calls.size) {
                            Caption("Keep incompatible calls in Waiting to review with another provider.")
                        }
                        TextButton({ chosen = if (chosen.isEmpty()) compatible.take(1000).map { it.id }.toSet() else emptySet() },
                            enabled = compatible.isNotEmpty() || chosen.isNotEmpty()) {
                            Text(if (chosen.isNotEmpty()) "Clear selection" else if (compatible.size > 1000) "Select first 1,000" else "Select compatible calls")
                        }
                    }
                    items(draft.calls, key = { it.id }) { call ->
                        val checked = call.id in chosen
                        val allowed = provider != null && call.supports(provider)
                        val editable = checked || allowed && chosen.size < 1000
                        Row(Modifier.fillMaxWidth().toggleable(checked, enabled = editable, role = Role.Checkbox) {
                            chosen = if (it) chosen + call.id else chosen - call.id
                        }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            Checkbox(checked, null, enabled = editable)
                            Column {
                                Text(call.displayName)
                                Caption("${clockLabel(call.duration.toLong())} · ${call.fileName}", maxLines = 2)
                                if (!allowed) Caption("Unavailable with this provider")
                            }
                        }
                    }
                }
                HorizontalDivider()
                if (blocked > 0) Text("$blocked incompatible. Change provider or clear these calls.", color = colors.error)
                else if (provider != null) Caption("${calls.size} selected · ${estimate(calls, provider)}", Modifier.padding(top = 8.dp))
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(dismiss) { Text("Cancel") }
                    Button({ save(name, calls, requireNotNull(provider)) },
                        enabled = blocked == 0 && provider != null && calls.isNotEmpty()) { Text("Save draft") }
                }
            }
        }
    }
}

@Composable
private fun BatchCard(
    batch: TranscriptionBatch, providers: List<Provider>, enabled: Boolean, stale: Boolean, edit: () -> Unit,
    change: (BatchChange) -> Unit, approve: (ProcessingAction, Provider) -> Unit,
) {
    var expanded by remember(batch.id) { mutableStateOf(false) }
    val provider = providers.find { it.id == batch.provider }
    val action = ProcessingAction.entries.find { it.expectedStatus == batch.status }
    val available = provider != null && batch.model != null && batch.requiredPolicy == null
    val missing = batch.missing.size
    Surface(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 6.dp), color = colors.surfaceVariant, shape = cardShape) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth().clickable { expanded = !expanded }, verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(batch.name, fontWeight = FontWeight.Bold)
                    Caption("${batch.status.replace('_', ' ').replaceFirstChar { it.uppercase() }} · ${batch.completedCount}/${batch.recordingIds.size} complete")
                }
                Action(if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                    if (expanded) "Hide calls" else "Show calls", { expanded = !expanded })
            }
            if (batch.status != "draft") LinearProgressIndicator(
                progress = { batch.completedCount.toFloat() / batch.recordingIds.size.coerceAtLeast(1) },
                modifier = Modifier.fillMaxWidth(),
            )
            Caption(listOfNotNull(provider?.name ?: batch.provider, batch.model, provider?.let { "${it.multiplier}×" }).joinToString(" · "))
            if (expanded) {
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = 260.dp)) {
                    items(batch.recordings, key = { it.id }) { call ->
                        val state = (call.jobState ?: call.status ?: "waiting").replace('_', ' ')
                        Column(Modifier.fillMaxWidth().padding(vertical = 8.dp)) {
                            Text(call.displayName)
                            Caption("${clockLabel(call.duration.toLong())} · $state")
                            if (call.uncertain) Text("Provider outcome unknown", color = colors.error)
                            else if (call.failed) call.processingStatus?.code?.let { Caption(it.replace('_', ' ')) }
                            else if (call.processingProgress?.transcriptAvailable == true && state != "completed") {
                                Caption("Transcript saved · ${call.processingProgress?.enrichmentState?.replace('_', ' ')}")
                            }
                        }
                    }
                }
            }
            if (batch.failedCount > 0) Text("${batch.failedCount} calls need review", color = colors.error)
            if (missing > 0) Text("$missing unavailable calls", color = colors.error)
            if (batch.status == "running") {
                OutlinedButton({ change(BatchChange.Pause) }, enabled = enabled) { Text("Pause") }
            }
            if (batch.status == "draft") {
                Row {
                    TextButton(edit, enabled = enabled) { Text("Edit draft") }
                    TextButton({ change(BatchChange.Remove) }, enabled = enabled) { Text("Remove") }
                }
            }
            if (batch.status in listOf("paused", "needs_review")) {
                if (missing > 0) OutlinedButton({ change(BatchChange.ExcludeDeleted) }, enabled = enabled) { Text("Exclude missing calls") }
                if (batch.requiredPolicy != null) OutlinedButton({ change(BatchChange.AdoptPolicy) }, enabled = enabled) {
                    Text("Review company provider")
                }
            }
            if (action != null) {
                val blocked = action == ProcessingAction.Retry &&
                    (batch.failures.isEmpty() || batch.failures.any { it.administratorRequired })
                when {
                    action == ProcessingAction.Start && provider != null && batch.recordings.any { !it.supports(provider) } ->
                        Caption("Some calls exceed the provider’s limits. Edit the draft before starting.")
                    blocked -> Caption("Ask your administrator to review the failed work.")
                    !available -> Caption("Check the provider and model before processing.")
                    missing == 0 -> FilledTonalButton({ approve(action, requireNotNull(provider)) }, enabled = enabled && !stale) {
                        Text("Review & ${action.name.lowercase()}")
                    }
                }
            }
        }
    }
}
