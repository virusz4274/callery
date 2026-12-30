package com.getcallery.mobile

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.CreateDocument
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal fun copyPrivate(context: Context, model: AccountState, text: String) {
    // Android's binder transaction budget is shared with other pending app messages.
    if (text.length > 300_000) {
        model.messages.tryEmit("Too long for the clipboard. Save a text file instead.")
        return
    }
    val clip = ClipData.newPlainText("Callery", text)
    clip.description.extras = PersistableBundle().apply {
        putBoolean("android.content.extra.IS_SENSITIVE", true)
    }
    try {
        checkNotNull(context.getSystemService(ClipboardManager::class.java)).setPrimaryClip(clip)
        if (Build.VERSION.SDK_INT < 33) model.messages.tryEmit("Copied to clipboard.")
    } catch (_: RuntimeException) { model.messages.tryEmit("Couldn’t copy to the clipboard.") }
}

private fun plainText(parts: List<TranscriptSegment>) = parts.joinToString("\n\n") {
    val time = it.start?.let { seconds -> "[${clockLabel(seconds.toLong())}] " }.orEmpty()
    "$time${it.speakerLabel}\n${it.text}"
}

@Composable
internal fun RecordingMenu(detail: RecordingDetail, parts: List<TranscriptSegment>, find: () -> Unit, reload: () -> Unit) {
    val model = detail.model
    val call = detail.recording
    val context = LocalContext.current.applicationContext
    var menu by remember { mutableStateOf(false) }
    var tags by remember { mutableStateOf(false) }
    var delete by remember { mutableStateOf(false) }
    var downloading by remember { mutableStateOf(false) }
    val saveTranscript = rememberLauncherForActivityResult(CreateDocument("text/plain")) { uri ->
        if (uri != null) model.run {
            val content = parts.ifEmpty { model.api.recording(call.id).passages(false) }
            withContext(Dispatchers.IO) {
                require(content.isNotEmpty())
                checkNotNull(context.contentResolver.openOutputStream(uri, "wt")).bufferedWriter().use {
                    it.write(plainText(content))
                }
            }
            model.messages.tryEmit("Transcript saved.")
        }
    }
    val saveAudio = rememberLauncherForActivityResult(CreateDocument(call.mimeType ?: "audio/*")) { uri ->
        if (uri != null) model.run {
            downloading = true
            try {
                saveDownload(context, model.api.download(call.id).url, uri)
                model.messages.tryEmit("Audio saved.")
            } finally { downloading = false }
        }
    }
    Box {
        Action(Icons.Rounded.MoreVert, "Recording options", { menu = true })
        DropdownMenu(menu, { menu = false }) {
            @Composable fun choice(text: String, enabled: Boolean = true, action: () -> Unit) {
                DropdownMenuItem(text = { Text(text) }, onClick = { menu = false; action() }, enabled = enabled)
            }
            choice("Refresh recording", !detail.busy, reload)
            if (detail.canEdit) {
                choice(if (call.isArchived) "Unarchive" else "Archive", detail.ready) {
                    detail.submit { detail.save(model.api.organize(call, isArchived = !call.isArchived)) }
                }
                choice("Edit tags", detail.ready) { tags = true }
            }
            if (parts.isNotEmpty()) {
                HorizontalDivider()
                choice("Find in transcript", action = find)
                choice("Copy transcript") { copyPrivate(context, model, plainText(parts)) }
                choice("Save transcript as TXT") {
                    saveTranscript.launch(call.fileName.substringBeforeLast('.') + ".txt")
                }
            }
            if ("recordings:download" in model.me.scopes) {
                choice(if (downloading) "Saving audio…" else "Save audio", !downloading) {
                    saveAudio.launch(call.fileName)
                }
            }
            if ("recordings:delete" in model.me.scopes && (!model.me.company || model.me.user.role == "admin")) {
                HorizontalDivider()
                DropdownMenuItem(text = { Text("Delete from Callery", color = colors.error) },
                    onClick = { menu = false; delete = true }, enabled = detail.ready)
            }
        }
    }
    if (tags) EditTags(detail) { tags = false }
    if (delete) Confirm("Delete from Callery?",
        "This permanently deletes the cloud recording, its transcript and share links. Files on your device stay in place.",
        "Delete", { delete = false }) {
        delete = false
        detail.submit {
            val result = model.api.deleteRecording(call.id)
            if (model.player.item?.id == call.id) model.player.stop()
            if (model.bookmark?.first?.id == call.id) model.bookmark = null
            model.backup.cache("position.${call.id}", "0")
            if (model.selected?.id == call.id) model.selected = null
            model.load()
            model.refreshAccount()
            model.messages.tryEmit(if (result.state == "pending") "Deletion requested." else "Recording deleted.")
        }
    }
}

@Composable
private fun EditTags(detail: RecordingDetail, close: () -> Unit) {
    val original = remember { detail.recording }
    var text by remember { mutableStateOf(original.tags.joinToString("\n")) }
    var conflict by remember { mutableStateOf(false) }
    val tags = text.lines().map { it.trim() }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }
    val valid = tags.size <= 50 && tags.all { it.length <= 64 && it.none(Char::isISOControl) }
    AlertDialog(onDismissRequest = close, title = { Text("Edit tags") }, text = {
        OutlinedTextField(text, { text = it }, Modifier.fillMaxWidth(), label = { Text("One tag per line") },
            minLines = 3, maxLines = 8, isError = !valid,
            supportingText = {
                if (conflict) Text("Tags changed elsewhere. Copy your draft and refresh first.", color = colors.error)
                else Text("Up to 50 tags, 64 characters each.")
            })
    }, confirmButton = {
        TextButton({
            detail.submit {
                try {
                    detail.save(detail.model.api.organize(original, tags = tags))
                    close()
                } catch (e: ApiException) {
                    if (e.status == 409) conflict = true else throw e
                }
            }
        }, enabled = !conflict && valid && tags != original.tags && detail.ready) { Text("Save") }
    }, dismissButton = { TextButton(close) { Text("Cancel") } })
}

@Composable
internal fun CorrectPassage(detail: RecordingDetail, index: Int, close: () -> Unit) {
    val original = remember { detail.recording }
    val segment = original.transcript?.getOrNull(index) ?: return
    val speaker = segment.speakerId?.takeIf { it.isNotBlank() }
    val previous = speaker?.let { original.speakerNames[it] }.orEmpty()
    var name by remember { mutableStateOf(previous) }
    var text by remember { mutableStateOf(segment.text) }
    var source by remember { mutableStateOf<String?>(null) }
    var reset by remember { mutableStateOf(false) }
    var conflict by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val changedName = name.trim().takeIf { it != previous }
    val changedText = text.takeIf { !reset && it != segment.text }?.trim()
    val valid = name.length <= 100 && (changedText == null || changedText.length in 1..100_000)
    val changed = reset || changedName != null || changedText != null
    val api = detail.model.api
    LaunchedEffect(original.id, index) {
        if (original.transcriptVersion > 0) {
            try {
                val editor = api.editor(original.id)
                conflict = editor.version != original.transcriptVersion || editor.revision != original.transcriptRevision
                if (!conflict) source = editor.originalTexts[index.toString()]
            } catch (e: Exception) { detail.model.report(e) }
        }
    }
    AlertDialog(onDismissRequest = close, title = { Text("Correct passage") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (speaker != null) OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(), singleLine = true,
                label = { Text("Speaker name") }, isError = name.length > 100,
                supportingText = { Text("Applies to this speaker throughout the recording. Clear to remove the name.") })
            OutlinedTextField(text, { text = it; reset = false }, Modifier.fillMaxWidth(), label = { Text("Transcript") },
                isError = text.isBlank(), minLines = 3, maxLines = 8)
            source?.let { initial ->
                TextButton({ reset = !reset; text = if (reset) initial else segment.text }) {
                    Text(if (reset) "Undo reset" else "Restore original text")
                }
            }
            if (conflict) Text("The transcript changed. Copy your draft and refresh before editing again.", color = colors.error)
            error?.let { Text(it, color = colors.error) }
        }
    }, confirmButton = {
        TextButton({
            detail.submit {
                error = null
                try {
                    detail.save(api.correct(original, index, changedText, reset, changedName))
                    close()
                } catch (e: ApiException) {
                    if (e.status == 409) conflict = true
                    else {
                        error = if (e.status == 413) "This correction is too long." else "Couldn’t save. Check your access and try again."
                        if (e.status == 401) throw e
                    }
                }
            }
        }, enabled = !conflict && changed && valid && detail.ready) { Text("Save") }
    }, dismissButton = { TextButton(close) { Text("Cancel") } })
}
