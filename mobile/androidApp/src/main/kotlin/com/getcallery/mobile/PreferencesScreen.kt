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
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import kotlinx.serialization.json.*

internal fun retentionLabel(policy: String) = when (policy) {
    "never" -> "Keep forever"
    "3m" -> "Delete after 3 months"
    "6m" -> "Delete after 6 months"
    "1y" -> "Delete after 1 year"
    else -> "Managed by server"
}

@Composable
private fun Option(title: String, selected: Boolean, description: String? = null, choose: () -> Unit) {
    Row(Modifier.fillMaxWidth().selectable(selected, role = Role.RadioButton, onClick = choose)
        .padding(horizontal = 22.dp, vertical = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        RadioButton(selected, null)
        Column(Modifier.padding(start = 16.dp)) {
            Text(title, fontWeight = FontWeight.Medium)
            description?.let { Caption(it) }
        }
    }
}

@Composable
internal fun PreferencesScreen(model: AccountState, tab: Tab) {
    var prefs by remember { mutableStateOf<Preferences?>(null) }
    var failed by remember { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    var saving by remember { mutableStateOf(false) }
    LaunchedEffect(retry) {
        failed = false
        try { prefs = model.api.preferences() }
        catch (e: Exception) { failed = true; model.report(e) }
    }
    fun save(body: JsonObject) {
        if (saving) return
        saving = true
        model.run {
            try {
                prefs = model.api.updatePreferences(body)
                model.refreshAccount()
                model.messages.tryEmit("Changes saved")
                if ("transcriptionSettings" in body) model.providers = model.api.providers()
            } finally { saving = false }
        }
    }
    val data = prefs
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 26.dp)) {
        if (tab == Tab.Alerts) {
            DeviceAlerts(model)
            HorizontalDivider(Modifier.padding(top = 12.dp))
        }
        if (failed) LineItem(Icons.Rounded.Refresh, "Retry loading settings", onClick = { retry++ })
        else if (data == null) LinearProgressIndicator(Modifier.fillMaxWidth())
        else if (data.company && tab in listOf(Tab.Retention, Tab.Processing)) {
            LineItem(Icons.Rounded.Business, "Managed by your organization",
                if (tab == Tab.Retention) retentionLabel(data.retention)
                else listOfNotNull(model.me.processing.mode, data.processing.defaultProvider).joinToString("  ·  "))
        } else key(data) {
            when (tab) {
                Tab.Profile -> {
                    var first by remember { mutableStateOf(data.firstName) }
                    var last by remember { mutableStateOf(data.lastName) }
                    var phone by remember { mutableStateOf(data.phoneNumber) }
                    LineItem(Icons.Rounded.Email, data.email, model.me.user.role.takeIf { it.isNotBlank() })
                    Column(Modifier.padding(horizontal = 22.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        OutlinedTextField(first, { first = it.take(100) }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("First name") })
                        OutlinedTextField(last, { last = it.take(100) }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Last name") })
                        OutlinedTextField(phone, { phone = it.take(40) }, Modifier.fillMaxWidth(), singleLine = true, label = { Text("Phone number") })
                    }
                    val valid = (first.isNotBlank() || first == data.firstName) && (last.isNotBlank() || last == data.lastName)
                    SaveChanges(saving, valid && (first != data.firstName || last != data.lastName || phone != data.phoneNumber)) {
                        save(buildJsonObject {
                            if (first != data.firstName) put("firstName", first.trim())
                            if (last != data.lastName) put("lastName", last.trim())
                            if (phone != data.phoneNumber) put("phoneNumber", phone.trim())
                        })
                    }
                }
                Tab.Alerts -> {
                    var digest by remember { mutableStateOf(data.activityDigest) }
                    Label("Activity digest by email")
                    listOf("off", "weekly", "monthly").forEach {
                        Option(it.replaceFirstChar(Char::uppercase), digest == it) { digest = it }
                    }
                    SaveChanges(saving, digest != data.activityDigest) {
                        save(buildJsonObject { putJsonObject("notificationSettings") { put("activityDigest", digest) } })
                    }
                }
                Tab.Retention -> Access(model, "recordings:delete") {
                    var policy by remember { mutableStateOf(data.retention) }
                    var confirm by remember { mutableStateOf(false) }
                    fun submit() = save(buildJsonObject { putJsonObject("storageSettings") { put("deletionPolicy", policy) } })
                    Caption("Choose how long Callery keeps uploaded recordings, including archived calls. Original files on your phone stay on this device.",
                        Modifier.padding(horizontal = 22.dp, vertical = 12.dp))
                    listOf("never", "3m", "6m", "1y").forEach { Option(retentionLabel(it), it == policy) { policy = it } }
                    SaveChanges(saving, policy != data.retention) { if (policy == "never") submit() else confirm = true }
                    if (confirm) Confirm("${retentionLabel(policy)}?",
                        "Existing recordings older than this limit may be permanently deleted on the next cleanup. This can’t be undone.",
                        "Apply policy", { confirm = false }) { confirm = false; submit() }
                }
                Tab.Processing -> Access(model, "recordings:transcribe") {
                    ProcessingSettings(data.processing, model.providers, saving, ::save)
                }
                else -> Unit
            }
        }
    }
}

@Composable
private fun SaveChanges(saving: Boolean, enabled: Boolean, click: () -> Unit) {
    Button(click, Modifier.fillMaxWidth().padding(22.dp), enabled = enabled && !saving) {
        Text(if (saving) "Saving…" else "Save changes")
    }
}

private fun Provider.details(): String = listOfNotNull(
    "$multiplier× usage", maximumAudioSeconds?.let { "Up to ${clockLabel(it.toLong())}" },
    "Server default".takeIf { isInstanceDefault }
).joinToString("  ·  ")

@Composable
private fun ProcessingSettings(options: ProcessOptions, providers: List<Provider>, saving: Boolean, save: (JsonObject) -> Unit) {
    val initial = options.defaultProvider?.takeIf { it.isNotBlank() } ?: providers.find { it.isInstanceDefault }?.id
    var provider by remember(initial) { mutableStateOf(initial) }
    var auto by remember { mutableStateOf(options.autoTranscribe) }
    var fallback by remember { mutableStateOf(options.longRecordingProvider) }
    var confirm by remember { mutableStateOf(false) }
    val selected = providers.find { it.id == provider }
    val showLong = selected?.id == "gemini" && selected.maximumAudioSeconds == 1800
    val alternatives = providers.filter { it.canReceiveLongRecordings && it.id in listOf("soniox", "elevenlabs") }
    val secondary = alternatives.find { it.id == fallback }
    val changed = auto != options.autoTranscribe || provider != initial || fallback != options.longRecordingProvider
    fun submit() = save(options.changes(auto, provider, initial, fallback))
    Box(Modifier.fillMaxWidth().toggleable(auto, role = Role.Switch, enabled = !saving) { auto = it }) {
        LineItem(Icons.Rounded.GraphicEq, "Automatic transcription", "Process new uploads. Historical imports wait for your approval.") {
            Switch(auto, onCheckedChange = null, enabled = !saving)
        }
    }
    Label("Default provider")
    if (selected == null) Caption("Your default is unavailable. Choose an available provider or turn off automatic transcription.",
        Modifier.padding(horizontal = 22.dp))
    providers.forEach { entry ->
        Option(entry.name, selected == entry, entry.details()) {
            if (provider != entry.id) { provider = entry.id; fallback = "none" }
        }
    }
    if (provider != initial && !options.defaultModel.isNullOrBlank()) {
        Caption("Switching providers replaces the saved custom model with the new provider’s default.",
            Modifier.padding(horizontal = 22.dp))
    }
    if (showLong && auto) {
        HorizontalDivider()
        Label("Recordings over 30 minutes")
        if (fallback != "none" && secondary == null)
            Caption("Your saved provider is unavailable. Choose another option or keep audio only.",
                Modifier.padding(horizontal = 22.dp))
        Option("Keep audio only", fallback == "none") { fallback = "none" }
        alternatives.forEach { entry ->
            Option(entry.name, secondary == entry, entry.details()) { fallback = entry.id }
        }
    }
    SaveChanges(saving, changed && (!auto || selected != null && (!showLong || fallback == "none" || secondary != null))) {
        if (auto) confirm = true else submit()
    }
    if (confirm) Confirm("Allow automatic transcription?",
        "New audio will be sent to ${selected?.name}." +
            (if (showLong && secondary != null) " Calls over 30 minutes go to ${secondary.name}." else "") +
            " This uses your transcription allowance and may incur charges.",
        "Allow and save", { confirm = false }) { confirm = false; submit() }
}
