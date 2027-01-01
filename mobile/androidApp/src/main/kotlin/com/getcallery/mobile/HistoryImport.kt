package com.getcallery.mobile

import android.net.Uri
import androidx.core.net.toUri
import androidx.compose.ui.Alignment
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.getcallery.mobile.api.*
import com.getcallery.mobile.sync.*
import com.getcallery.mobile.ui.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

private data class ImportCandidate(val uri: Uri, val name: String, val size: Long, val reason: String?)

@Composable
internal fun UploadPicker(model: AccountState, held: Boolean) {
    var excluded by remember { mutableStateOf(emptySet<Uri>()) }
    val resolver = LocalContext.current.contentResolver
    var picked by remember { mutableStateOf<List<Uri>>(emptyList()) }
    var preview by remember { mutableStateOf<List<ImportCandidate>?>(null) }
    var saving by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) {
        picked = it.distinct()
        excluded = emptySet()
    }
    fun close() {
        if (saving) return
        picked = emptyList()
        preview = null
        error = null
    }
    OutlinedButton({ picker.launch(arrayOf("audio/*", "application/ogg", "video/mp4", "video/webm", "video/3gpp")) },
        enabled = picked.isEmpty(), modifier = Modifier.fillMaxWidth()) { Text(if (held) "Import older recordings" else "Choose audio files") }
    if (picked.isEmpty()) return
    val backup by model.status.collectAsStateWithLifecycle()
    LaunchedEffect(picked) {
        try {
            val caps = model.api.capabilities()
            val documents = RecordingDocuments(resolver)
            preview = withContext(Dispatchers.IO) {
                val known = backup.files.filterNot { it.state in setOf("Cancelled", "Baseline") }
                    .mapTo(mutableSetOf()) { documentKey(it.uri.toUri()) }
                picked.map { uri ->
                    val file = documents.inspect(uri)
                    val reason = when {
                        !known.add(documentKey(uri)) -> "Already in backup or selected"
                        file.name.substringAfterLast('.', "").lowercase() !in caps.formats -> "Unsupported type"
                        chooseUploadMode(caps, file.size) == null -> "Invalid or oversized file"
                        else -> null
                    }
                    ImportCandidate(uri, file.name, file.size, reason)
                }
            }
        } catch (e: Exception) {
            model.report(e)
            error = "Couldn’t check the selected files or your server’s upload limits."
        }
    }
    val allowed = preview.orEmpty().filter { it.reason == null && it.uri !in excluded }
    val bytes = allowed.sumOf { it.size }
    AlertDialog(
        onDismissRequest = ::close,
        title = { Text(if (held) "Review import" else "Review upload") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("${model.me.user.name}  ·  ${model.session.origin}")
                if (preview != null) {
                    Text("${allowed.size} recordings  ·  ${sizeLabel(bytes)}")
                    Caption(if (held) "Recordings stay in Waiting until you approve a batch. Storage charges may apply. The original files stay on this device."
                        else "Transcription is ${model.me.processing.mode}. Storage and processing may incur charges. Only upload calls you have permission to share.")
                    if (backup.paused) Caption("Backup is paused. Resume in Backup to begin uploading.")
                    model.me.retention?.let { Caption("Server retention · ${retentionLabel(it)}") }
                    if (!model.me.storageUnlimited) model.me.plan?.let { plan ->
                        val includedRemaining = (plan.storageAllowance - model.me.storageUsed).toLong().coerceAtLeast(0L)
                        Caption("${sizeLabel(includedRemaining)} of included storage remained at the last check. Callery verifies storage access during upload.")
                    }
                    if (picked.size != allowed.size) Text("${picked.size - allowed.size} files will be skipped.", color = colors.error)
                    LazyColumn(Modifier.fillMaxWidth().heightIn(max = 160.dp)) {
                        items(preview.orEmpty()) {
                            val checked = it.uri !in excluded && it.reason == null
                            Row(Modifier.fillMaxWidth().toggleable(checked, enabled = it.reason == null && !saving, role = Role.Checkbox) { include ->
                                excluded = if (include) excluded - it.uri else excluded + it.uri
                            }.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(checked, null, enabled = it.reason == null && !saving)
                                Caption(listOfNotNull(it.reason, it.name).joinToString(" · "), Modifier.padding(start = 8.dp), 2)
                            }
                        }
                    }
                }
                if (saving || preview == null && error == null) LinearProgressIndicator(Modifier.fillMaxWidth())
                error?.let { Text(it, color = colors.error) }
            }
        },
        dismissButton = { TextButton(::close, enabled = !saving) { Text("Cancel") } },
        confirmButton = {
            Button({
                saving = true
                model.run {
                    try {
                        // No fallback to regular backup. The server must create a durable hold first.
                        val hold = if (held) model.api.createHeldImport() else null
                        model.backup.addFiles(allowed.map { it.uri }, hold)
                        model.messages.tryEmit(if (held) "Import queued. Track uploads in Backup." else "Recordings added to backup.")
                        saving = false
                        close()
                    } catch (failure: Exception) {
                        error = when (failure) {
                            is BackupPermissionLimit -> "Android can’t keep access to all these files. Choose fewer files or finish pending uploads first."
                            is IllegalArgumentException -> "A file is already in backup or could not be read. Choose other files."
                            is SecurityException -> "Android could not keep access to these files. Try fewer files from local storage."
                            else -> "Upload could not be confirmed. Check Backup before trying again."
                        }
                        if (failure is ApiException && failure.status == 401) model.report(failure)
                    } finally { saving = false }
                }
            }, enabled = !saving && allowed.isNotEmpty() && error == null) { Text(if (held) "Queue import" else "Queue upload") }
        },
    )
}

@Composable
internal fun IndexingDialog(model: AccountState, dismiss: () -> Unit) {
    val query = remember { model.query }
    val scope = remember {
        IndexingScope(query.archiveState, query.tags, true.takeIf { query.starred }, query.contact, query.startDate, query.endDate)
    }
    var status by remember { mutableStateOf<IndexingStatus?>(null) }
    var failure by remember { mutableStateOf<String?>(null) }
    var saving by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    LaunchedEffect(refresh) {
        failure = null
        status = null
        try {
            status = model.api.indexingStatus(scope)
        } catch (e: Exception) {
            if (e is ApiException && e.status == 401) model.report(e)
            failure = "Can’t check indexing. Check transcription access and your server’s search settings."
        }
    }
    val maximum = status?.let { minOf(100, it.available, it.batchSize) } ?: 0
    AlertDialog(
        onDismissRequest = { if (!saving) dismiss() },
        title = { Text("Index saved transcripts") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(buildList {
                    add(when (scope.archiveState) { "all" -> "All calls"; "archived" -> "Archived calls"; else -> "Active calls" })
                    if (query.starred) add("Starred")
                    query.contact?.let { add(query.contactName ?: "Selected contact") }
                    addAll(query.tags)
                    query.startDate?.let { add("From $it") }
                    query.endDate?.let { add("Through $it") }
                }.joinToString("  ·  "))
                if (query.term.isNotBlank() || query.needsTranscription) {
                    Caption("Search words and transcription status are ignored. Only the filters above apply.")
                }
                status?.let {
                    Text("${it.available} ready to queue")
                    Caption("Across your account · ${it.queued} queued · ${it.running} running · ${it.needsReview} need review")
                    if (!it.ready) Text("Your server needs to finish setting up search.", color = colors.error)
                    else if (maximum > 0) Caption("Up to $maximum saved transcripts will be sent for search indexing. Embedding charges may apply. Audio stays unchanged.")
                }
                if (saving || status == null && failure == null) LinearProgressIndicator(Modifier.fillMaxWidth())
                failure?.let { Text(it, color = colors.error) }
            }
        },
        dismissButton = { TextButton(dismiss, enabled = !saving) { Text("Close") } },
        confirmButton = {
            if (failure != null || status?.ready == false || maximum == 0) {
                TextButton({ refresh++ }, enabled = failure != null || status != null) { Text("Refresh") }
            } else Button({
                saving = true
                model.run {
                    try {
                        val receipt = model.api.approveIndexing(scope, maximum)
                        model.messages.tryEmit("${receipt.queued} queued · ${receipt.alreadyReady} ready · ${receipt.needsReview} need review")
                        dismiss()
                    } catch (e: Exception) {
                        if (e is ApiException && e.status == 401) model.report(e)
                        failure = "Couldn’t confirm the queue. Refresh to check what was accepted."
                    } finally { saving = false }
                }
            }, enabled = !saving) { Text("Index up to $maximum") }
        },
    )
}
