package com.getcallery.mobile

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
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
import com.getcallery.mobile.sync.*
import com.getcallery.mobile.ui.*
import java.time.Instant


@Composable
internal fun BackupScreen(model: AccountState, status: BackupStatus) {
    val backup = model.backup
    var confirmation by remember { mutableStateOf(false) }
    var cancel by remember { mutableStateOf<BackupFile?>(null) }
    fun selected(uri: Uri?) {
        if (uri == null) return
        model.run {
            try {
                backup.selectFolder(uri, status.unmetered)
                model.messages.tryEmit("Folder connected. Watching for new recordings.")
            } catch (_: BackupPermissionLimit) {
                model.messages.tryEmit("Android file access is full. Finish or cancel pending uploads and try again.")
            } catch (e: IllegalArgumentException) {
                model.messages.tryEmit("Can’t read that folder. Choose an accessible recordings folder.")
            }
        }
    }
    val tree = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocumentTree(), ::selected)
    val active = status.folder != null || status.files.isNotEmpty()
    LazyColumn(contentPadding = PaddingValues(bottom = 24.dp)) {
        item {
            if ("recordings:upload" !in model.me.scopes) {
                Access(model, "recordings:upload") {}
                return@item
            }
            val title = when {
                status.scanning -> "Checking folder…"
                status.paused -> "Backup paused"
                status.folder != null -> "Automatic backup is on"
                else -> "Back up new calls"
            }
            Surface(Modifier.padding(horizontal = 18.dp).fillMaxWidth(), shape = cardShape, color = colors.primaryContainer) {
                Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(9.dp)) {
                    Icon(if (status.paused) Icons.Rounded.PauseCircle else Icons.Rounded.CloudUpload,
                        null, Modifier.size(32.dp), tint = colors.primary)
                    Text(title, fontWeight = FontWeight.Bold, fontSize = 20.sp, color = colors.onPrimaryContainer)
                    Caption(if (!active) "Select the folder your phone saves recordings in. Existing files stay on this device."
                        else "${status.uploaded} backed up  ·  ${status.pending} waiting")
                    if (status.lastScan > 0) Caption("Last checked ${dateLabel(Instant.ofEpochMilli(status.lastScan).toString())}")
                    if (status.scanning) LinearProgressIndicator(Modifier.fillMaxWidth())
                    status.error?.let { Text(it, color = colors.error) }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (status.folder == null)
                            Button({ confirmation = true }, enabled = !status.scanning) { Text("Choose folder") }
                        else if (!status.paused) Button({
                            model.run { backup.syncNow(); model.messages.tryEmit("Backup check scheduled.") }
                        }, enabled = !status.scanning) { Text("Sync now") }
                        if (active) TextButton({ model.run { backup.setPaused(!status.paused) } }) {
                            Text(if (status.paused) "Resume" else "Pause")
                        }
                    }
                }
            }
            Label("Sources")
            if (status.folder != null) LineItem(Icons.Rounded.Folder, status.folder.orEmpty(),
                "New audio files in this folder only. Tap to change.", { confirmation = true })
            Column(Modifier.padding(horizontal = 18.dp, vertical = 6.dp)) {
                UploadPicker(model, held = false)
                TextButton({ model.navigate(Tab.Transcription) }, Modifier.fillMaxWidth()) { Text("Import without automatic transcription") }
            }
            LineItem(Icons.Rounded.Wifi, "Unmetered networks only", "Wait for Wi-Fi or another unmetered connection.") {
                Switch(checked = status.unmetered, onCheckedChange = { model.run { backup.setUnmetered(it) } })
            }
            HorizontalDivider(color = colors.outlineVariant)
            Label("Backup activity")
            if (status.files.isEmpty()) Caption("No files queued. Android checks periodically and when you open Callery.",
                Modifier.padding(horizontal = 22.dp))
        }
        if ("recordings:upload" in model.me.scopes) items(status.files, key = { it.uri }) { entry ->
            val id = entry.recordingId ?: "local:${entry.uri.hashCode()}"
            val playing = model.player.item?.id == id && model.player.playing
            Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 5.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Action(if (playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow, if (playing) "Pause" else "Play file", {
                        model.player.play(Recording(id, entry.name, entry.size, ""), entry.uri)
                    }, enabled = entry.state != "Checking")
                    Column(Modifier.weight(1f)) {
                        Text(entry.name, maxLines = 1, overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.Medium)
                        Caption("${entry.state}  ·  ${sizeLabel(entry.size)}")
                    }
                    if (entry.recordingId == null) {
                        if (entry.state in setOf("Queued", "Uploading", "Retrying"))
                            Action(Icons.Rounded.PauseCircle, "Pause upload", { model.run { backup.pauseFile(entry.uri) } })
                        if (entry.state == "Paused")
                            Action(Icons.Rounded.CloudUpload, "Resume upload", { model.run { backup.retry(entry.uri) } })
                        if (entry.state == "Needs attention")
                            Action(Icons.Rounded.Refresh, "Retry upload", { model.run { backup.retry(entry.uri) } })
                        Action(Icons.Rounded.Close, "Cancel backup", { cancel = entry })
                    } else Icon(Icons.Rounded.CheckCircle, "Backed up", Modifier.padding(10.dp), tint = colors.tertiary)
                }
                if (entry.state == "Uploading" && entry.size > 0) LinearProgressIndicator(
                    progress = { (entry.progress.toFloat() / entry.size).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth().padding(start = 48.dp, top = 5.dp))
                entry.error?.let { Text(it, Modifier.padding(start = 48.dp), color = colors.error, fontSize = 14.sp) }
            }
        }
    }
    if (confirmation) {
        val whom = model.me.user.name.ifBlank { "your account" }
        val mode = if (model.me.processing.mode == "automatic") "Automatic transcription is on."
            else "Transcription is ${model.me.processing.mode}."
        val what = when {
            status.folder != null -> "Changing folders removes pending uploads from the previous folder. Callery will back up new audio in the selected folder. Existing files and subfolders are skipped. Choosing the same folder restores access."
            else -> "Callery will periodically upload new audio files directly inside the selected folder. Existing files and subfolders are skipped."
        }
        Confirm("Enable automatic backup?",
            "$what\n\nDestination\n$whom on ${model.session.origin}\n\n$mode Storage and transcription may incur charges under your account settings. Only upload calls you have permission to share.",
            "Choose folder", { confirmation = false }) {
            confirmation = false
            tree.launch(null)
        }
    }
    cancel?.let { entry ->
        Confirm("Cancel backup?", "Remove ${entry.name} from this queue? The original stays on your phone.",
            "Cancel backup", { cancel = null }) {
            cancel = null
            model.run { backup.cancel(entry.uri) }
        }
    }
}

@Composable
internal fun Confirm(title: String, body: String, action: String, dismiss: () -> Unit, confirm: () -> Unit) {
    AlertDialog(onDismissRequest = dismiss, title = { Text(title) },
        text = { Text(body, Modifier.verticalScroll(rememberScrollState())) },
        confirmButton = { TextButton(confirm) { Text(action) } },
        dismissButton = { TextButton(dismiss) { Text("Go back") } })
}
