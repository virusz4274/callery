package com.getcallery.mobile

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.CreateDocument
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun ExportScreen(model: AccountState) {
    if (!model.me.scopes.containsAll(listOf("archive:export", "recordings:read", "recordings:download"))) {
        Empty(Icons.Rounded.Lock, "Export permission required",
            "Reconnect with archive export and recording download permissions to prepare an archive.")
        return
    }
    val context = LocalContext.current.applicationContext
    val api = model.api
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var job by remember { mutableStateOf<ArchiveJob?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var submitting by remember { mutableStateOf(false) }
    var downloading by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var confirm by remember { mutableStateOf(false) }
    var retryId by remember { mutableStateOf<String?>(null) }
    val running = job?.status in listOf("pending", "processing")
    val busy = submitting || loading
    // The document picker can outlive this Activity. Save only the user's selection.
    var selectedId by rememberSaveable(model.session.key) { mutableStateOf<String?>(null) }
    var selectedPart by rememberSaveable(model.session.key) { mutableIntStateOf(0) }
    val save = rememberLauncherForActivityResult(CreateDocument("application/zip")) { destination ->
        val id = selectedId
        val index = selectedPart
        selectedId = null
        if (id != null && destination != null) model.run {
            downloading = true
            try {
                // Renew the link after the picker and verify the requested archive hasn't been replaced.
                val url = api.exportStatus()?.partUrl(id, index)
                if (url.isNullOrBlank()) model.messages.tryEmit("This part is unavailable. Refresh the archive.")
                else {
                    saveDownload(context, url, destination)
                    model.messages.tryEmit("Saved archive part ${index + 1}.")
                }
            } catch (e: CancellationException) { throw e }
            catch (e: ApiException) { throw e }
            catch (_: Exception) {
                model.messages.tryEmit("Download interrupted. Discard the partial file and try again.")
            } finally { downloading = false }
        }
    }
    suspend fun refresh() {
        if (loading) return
        loading = true
        try {
            job = api.exportStatus()
            loaded = true
            error = null
        } catch (e: CancellationException) { throw e }
        catch (e: Exception) {
            if (e is ApiException && e.status == 401) model.report(e)
            error = "Couldn’t load the archive status. Refresh to try again."
        } finally { loading = false }
    }
    LaunchedEffect(model, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            if (!submitting) refresh()
            snapshotFlow { job?.status in listOf("pending", "processing") }.collect { active ->
                if (active) {
                    while (job?.status in listOf("pending", "processing")) {
                        delay(10_000)
                        if (!submitting) refresh()
                    }
                }
            }
        }
    }
    fun download(id: String, date: String, index: Int) {
        selectedId = id
        selectedPart = index
        save.launch("Callery-${date.take(10)}-part-${index + 1}.zip")
    }
    LazyColumn(contentPadding = PaddingValues(bottom = 24.dp)) {
        item {
            Caption("Save your audio, transcripts, metadata and an offline viewer. Large libraries are split into ZIP files. Archives expire after seven days.",
                Modifier.padding(horizontal = 22.dp, vertical = 12.dp))
            Row(Modifier.fillMaxWidth().padding(horizontal = 22.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween) {
                Button({ retryId = null; confirm = true }, enabled = loaded && !busy && !running && error == null) {
                    Text(if (submitting) "Requesting…" else if (running) "Export in progress" else "Start export")
                }
                Action(Icons.Rounded.Refresh, "Refresh export status", { scope.launch { refresh() } }, !busy)
            }
            if (loading && !loaded || downloading) {
                if (downloading) Caption("Saving ZIP file…", Modifier.padding(horizontal = 22.dp, vertical = 8.dp))
                LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 8.dp))
            }
            error?.let { Text(it, Modifier.padding(horizontal = 22.dp, vertical = 12.dp), color = colors.error) }
        }
        val current = job ?: return@LazyColumn
        item {
            Label("Latest export")
            val percent = current.progress.toInt().coerceIn(0, 100)
            val title = when (current.status) {
                "completed" -> if (current.missingAudio > 0) "Incomplete" else "Ready to download"
                "processing" -> "Preparing archive · $percent%"
                "pending" -> "Queued"
                else -> "Export failed"
            }
            LineItem(Icons.Rounded.Archive, title, dateLabel(current.createdAt))
            if (running) {
                if (current.status == "pending") LinearProgressIndicator(Modifier.fillMaxWidth().padding(horizontal = 22.dp))
                else LinearProgressIndicator(progress = { percent / 100f },
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 22.dp))
                Caption("Updates automatically. You can leave this screen while Callery prepares the files.",
                    Modifier.padding(horizontal = 22.dp, vertical = 8.dp))
            }
            current.error?.let { Text(it, Modifier.padding(horizontal = 22.dp, vertical = 8.dp), color = colors.error) }
            if (current.missingAudio > 0) Caption(
                "Missing audio files · ${current.missingAudio}. Metadata and transcripts are still included.",
                Modifier.padding(horizontal = 22.dp, vertical = 8.dp))
            if (current.retryAvailable) {
                OutlinedButton({ retryId = current.id; confirm = true },
                    Modifier.padding(horizontal = 22.dp, vertical = 8.dp), enabled = !busy && !running) {
                    Text(if (current.status == "completed") "Rebuild after restoring audio" else "Retry export")
                }
            } else current.retryUnavailableReason?.let {
                Caption(it, Modifier.padding(horizontal = 22.dp, vertical = 8.dp))
            }
            if (current.parts.isNotEmpty()) Label(if (current.status == "completed") "Archive parts" else "Earlier incomplete archive")
        }
        items(current.parts.size) { index ->
            ArchiveDownload(index, current.parts.size, downloading || current.parts[index].url.isNullOrBlank()) {
                download(current.id, current.createdAt, index)
            }
        }
        current.previousArchive?.let { previous ->
            item { Label("Previous export · ${dateLabel(previous.createdAt)}") }
            items(previous.parts.size) { index ->
                ArchiveDownload(index, previous.parts.size, downloading || previous.parts[index].url.isNullOrBlank()) {
                    download(previous.id, previous.createdAt, index)
                }
            }
        }
    }
    if (confirm) Confirm(if (retryId != null) "Retry this archive?" else "Prepare a full archive?",
        if (retryId != null) "Callery will use the available retry for this export. Restore any missing audio first."
        else "Callery will package your full library, including private conversations. Store the downloaded files somewhere safe.",
        if (retryId != null) "Retry" else "Prepare", { confirm = false }) {
        confirm = false
        submitting = true
        val retry = retryId
        model.run {
            try {
                api.requestExport(retry)
                refresh()
            } catch (e: ApiException) {
                if (e.code == "export_unavailable") {
                    model.messages.tryEmit("An export isn’t available right now. You can still save recordings individually.")
                    refresh()
                } else throw e
            } finally { submitting = false }
        }
    }
}

@Composable
private fun ArchiveDownload(index: Int, total: Int, disabled: Boolean, download: () -> Unit) {
    LineItem(Icons.Rounded.Download, "Part ${index + 1} of $total", "ZIP archive",
        onClick = if (disabled) null else download)
}
