package com.getcallery.mobile

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*

@Composable
internal fun RecordingProcessingPanel(detail: RecordingDetail) {
    val model = detail.model
    val call = detail.recording
    val status = detail.status
    var transcribe by remember { mutableStateOf(false) }
    var refresh by remember { mutableStateOf<RefreshMode?>(null) }
    val completed = call.transcriptionStatus == "completed"
    val resume = status?.retryAction == "resume_enrichment"
    val failed = call.transcriptionStatus == "failed" || status?.state in listOf("failed", "needs_review", "blocked")
    val stale = call.derivedContentStale.filterValues { it }.keys
    val info = listOfNotNull(call.languageCode, call.transcriptionProvider, call.transcriptionModel)
        .filter { it.isNotBlank() }.joinToString("  ·  ")
    if (info.isNotBlank()) Caption(info, Modifier.padding(horizontal = 22.dp, vertical = 12.dp))
    if (detail.running) {
        val phase = when (status?.stage) {
            "summary" -> "Preparing summary"
            "transliteration" -> "Transliterating transcript"
            "embedding" -> "Updating search"
            else -> "Processing recording"
        }
        LineItem(Icons.Rounded.HourglassTop, phase, "Updates automatically")
        return
    }
    if (detail.error != null || detail.loading) return
    if (failed) {
        val reason = when {
            status?.retryAction == "contact_admin" -> "Your administrator needs to review this job."
            status?.retryAction == "review_provider" -> "Callery couldn’t confirm the previous charge. Review the provider outcome before retrying."
            status?.code == "provider_quota" -> "The provider’s quota has been reached. Try again later."
            resume -> "The transcript was saved. You can resume the remaining work."
            else -> "Callery couldn’t finish processing this call."
        }
        LineItem(Icons.Rounded.Info, "Processing needs attention", reason)
        if (status?.retryAction in listOf("contact_admin", "none")) return
    } else if (call.transcript.isNullOrEmpty()) {
        Caption(when {
            completed -> "No transcript text available."
            model.me.processing.mode == "off" -> "Transcription is off for this account."
            else -> "This recording hasn’t been transcribed."
        }, Modifier.padding(horizontal = 22.dp, vertical = 10.dp))
    }
    if (stale.isNotEmpty()) LineItem(Icons.Rounded.Update, "Transcript edited",
        "Refresh to update " + stale.joinToString(", ") { if (it == "embedding") "search" else it } + ".")
    if (!detail.canTranscribe) return
    if (resume && call.transcriptRefreshPending) {
        if (detail.canEdit && call.transcriptRevision != null)
            TextButton({ refresh = RefreshMode.Resume }, Modifier.padding(start = 14.dp), enabled = detail.ready) {
                Text("Resume refresh")
            }
    } else if (!completed && (resume || call.transcript.isNullOrEmpty() || detail.canEdit && call.transcriptRevision != null)) {
        FilledTonalButton({ transcribe = true }, Modifier.padding(horizontal = 22.dp, vertical = 8.dp),
            enabled = detail.ready) {
            Text(when {
                resume -> "Resume processing"
                failed -> "Retry transcription"
                else -> "Request transcription"
            })
        }
    } else if (detail.editableTranscript) {
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp)) {
            if (stale.isNotEmpty()) TextButton({ refresh = RefreshMode.All }, enabled = detail.ready) { Text("Refresh AI results") }
            if ("embedding" in stale) TextButton({ refresh = RefreshMode.Search }, enabled = detail.ready) { Text("Refresh search only") }
            TextButton({ transcribe = true }, enabled = detail.ready) { Text("Transcribe again") }
        }
    }
    if (transcribe) TranscribeDialog(detail, resume) { transcribe = false }
    refresh?.let { mode ->
        Confirm(if (mode == RefreshMode.Search) "Refresh search?" else "Refresh AI results?",
            "Callery will process the saved transcript. This may use paid AI services. Audio won’t be transcribed again.",
            if (mode == RefreshMode.Resume) "Resume" else "Refresh", { refresh = null }) {
            refresh = null
            detail.submit {
                model.api.refreshTranscript(call, mode)
                detail.queued()
            }
        }
    }
}

@Composable
private fun TranscribeDialog(detail: RecordingDetail, resume: Boolean, close: () -> Unit) {
    val model = detail.model
    val original = remember { detail.recording }
    val replacing = !resume && !original.transcript.isNullOrEmpty()
    var selected by remember { mutableStateOf<String?>(null) }
    var review by remember { mutableStateOf(false) }
    val providers = model.providers
    val preference = model.me.processing.provider
    val default = providers.find { it.id == preference } ?: providers.find { it.isInstanceDefault }
    val target = if (selected == null) default else providers.find { it.id == selected }
    val withinLimit = target?.maximumAudioSeconds?.let { original.duration <= it } != false
    fun submit(acknowledged: Boolean) {
        detail.submit {
            try {
                model.api.transcribe(original.id, acknowledgeProviderOutcome = acknowledged,
                    provider = selected, replaceTranscriptEdits = original.takeIf { replacing })
                close()
                detail.queued()
            } catch (e: ApiException) {
                if (e.code == "transcription_review_required" && !acknowledged) review = true
                else { close(); throw e }
            } catch (e: Exception) { close(); throw e }
        }
    }
    if (review) {
        Confirm("Submit again?", "The provider may have processed and billed the previous attempt. " +
            "Trying again could charge your account a second time.", "Submit again", close) { submit(true) }
        return
    }
    val title = when {
        resume -> "Resume processing?"
        replacing -> "Replace transcript?"
        else -> "Transcribe this call?"
    }
    AlertDialog(onDismissRequest = close, title = { Text(title) }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (replacing) Text("This replaces the current transcript, including your corrections and speaker names.", color = colors.error)
            if (resume) Text("Callery will resume work on the saved transcript without sending the audio for transcription again.")
            else {
                Text("Callery sends the audio to the selected provider. This uses transcription time and may incur charges.")
                val label = default?.name ?: preference
                if (model.me.company || providers.isEmpty()) {
                    Caption("Account provider" + (label?.let { " · $it" } ?: ""))
                } else {
                    ProviderRow("Account default" + (label?.let { " · $it" } ?: ""), selected == null, true) { selected = null }
                    providers.forEach { provider ->
                        val max = provider.maximumAudioSeconds
                        val allowed = max == null || original.duration <= max
                        val limit = if (max != null && !allowed) " · limit ${clockLabel(max.toLong())}" else ""
                        ProviderRow("${provider.name} · ${provider.multiplier}×$limit", selected == provider.id, allowed) {
                            selected = provider.id
                        }
                    }
                }
                if (!withinLimit) Text("This call exceeds the provider’s duration limit.", color = colors.error)
            }
        }
    }, confirmButton = {
        TextButton({ submit(false) }, enabled = detail.ready && (resume || withinLimit)) {
            Text(if (resume) "Resume" else if (replacing) "Replace" else "Transcribe")
        }
    }, dismissButton = { TextButton(close) { Text("Cancel") } })
}

@Composable
private fun ProviderRow(label: String, selected: Boolean, enabled: Boolean, choose: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(enabled = enabled, onClick = choose).heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        RadioButton(selected, onClick = null, enabled = enabled)
        Text(label, color = if (enabled) colors.onSurface else colors.onSurfaceVariant)
    }
}
