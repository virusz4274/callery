package com.getcallery.mobile

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.text.format.DateFormat
import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import com.getcallery.mobile.api.*
import com.getcallery.mobile.ui.*
import java.time.Instant
import java.time.Duration
import java.time.LocalDateTime
import java.time.ZoneId
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

private fun ShareLink.expiration(): Instant? = runCatching { Instant.parse(expiresAt) }.getOrNull()

internal fun ShareLink.activeAt(now: Instant): Boolean =
    status == "active" && revokedAt == null && expiration()?.isAfter(now) == true

private fun chooseExpiration(context: Context, previous: Instant, set: (Instant) -> Unit) {
    val zone = ZoneId.systemDefault()
    val time = previous.atZone(zone)
    DatePickerDialog(context, { _, year, month, day ->
        TimePickerDialog(context, { _, hour, minute ->
            set(LocalDateTime.of(year, month + 1, day, hour, minute).atZone(zone).toInstant())
        }, time.hour, time.minute, DateFormat.is24HourFormat(context)).show()
    }, time.year, time.monthValue - 1, time.dayOfMonth).apply {
        datePicker.minDate = System.currentTimeMillis()
    }.show()
}

@Composable
internal fun RecordingShares(detail: RecordingDetail, close: () -> Unit) {
    val context = LocalContext.current
    val model = detail.model
    val id = detail.recording.id
    val api = model.api
    var links by remember { mutableStateOf<List<ShareLink>?>(null) }
    var duration by remember { mutableIntStateOf(24) }
    var custom by remember { mutableStateOf<Instant?>(null) }
    var revoke by remember { mutableStateOf<ShareLink?>(null) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var now by remember { mutableStateOf(Instant.now()) }

    // A link may expire while this dialog remains open.
    LaunchedEffect(links, custom) {
        while (true) {
            now = Instant.now()
            val next = (links.orEmpty().filter { it.activeAt(now) }.mapNotNull { it.expiration() } +
                listOfNotNull(custom?.takeIf { it.isAfter(now) })).minOrNull() ?: break
            delay(Duration.between(now, next).toMillis().coerceIn(1L, 60_000L))
        }
    }

    fun request(action: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        model.run {
            try { action() }
            catch (e: CancellationException) { throw e }
            catch (e: Exception) {
                if (e is ApiException && e.status == 401) throw e
                error = if (e is ApiException && e.status == 403) "Sharing is unavailable for this account."
                    else "Couldn’t confirm your links. Reload to check their status."
            } finally { busy = false }
        }
    }
    fun fetch() = request { links = api.shares(id) }
    LaunchedEffect(id) { fetch() }
    AlertDialog(onDismissRequest = close, title = { Text("Share links") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("Anyone with a link can access the audio, transcript and summary until it expires or you revoke it.")
            Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                listOf(1 to "1 hour", 24 to "1 day", 168 to "7 days").forEach { (hours, label) ->
                    FilterChip(custom == null && duration == hours, { duration = hours; custom = null }, { Text(label) })
                }
            }
            OutlinedButton({
                chooseExpiration(context, custom ?: Instant.now().plusSeconds(duration * 3600L)) { custom = it }
            }) { Text(custom?.let { dateLabel(it.toString()) } ?: "Choose date and time") }
            val future = custom?.isAfter(now) != false
            if (!future) Text("Choose a future time.", color = colors.error)
            FilledTonalButton({
                val expires = custom ?: Instant.now().plusSeconds(duration * 3600L)
                request {
                    val link = api.createShare(id, expires.toString())
                    links = listOf(link) + links.orEmpty()
                }
            }, enabled = !busy && links != null && future && error == null) { Text("Create public link") }
            if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            error?.let { Text(it, color = colors.error) }
            if (links?.isEmpty() == true) Caption("No links yet.")
            links.orEmpty().forEach { link ->
                HorizontalDivider()
                val active = link.activeAt(now)
                Caption("Created ${dateLabel(link.createdAt)}")
                Text(when {
                    link.status == "revoked" -> "Revoked" + (link.revokedAt?.let { " · ${dateLabel(it)}" } ?: "")
                    active -> "Expires ${dateLabel(link.expiresAt)}"
                    else -> "Expired ${dateLabel(link.expiresAt)}"
                })
                if (active && error == null) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    Action(Icons.Rounded.ContentCopy, "Copy link", {
                        now = Instant.now()
                        if (link.activeAt(now)) copyPrivate(context, model, link.url)
                    }, !busy)
                    Action(Icons.Rounded.Share, "Send link", {
                        now = Instant.now()
                        if (!link.activeAt(now)) return@Action
                        try {
                            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, link.url)
                            context.startActivity(Intent.createChooser(send, "Share recording link"))
                        } catch (_: ActivityNotFoundException) { error = "No app is available to share links." }
                    }, !busy)
                    TextButton({ revoke = link }, enabled = !busy) { Text("Revoke", color = colors.error) }
                }
            }
        }
    }, confirmButton = { TextButton(close) { Text("Done") } },
        dismissButton = { TextButton(::fetch, enabled = !busy) { Text("Reload") } })
    revoke?.let { link ->
        Confirm("Revoke this link?", "People using it will lose access. Any copies they already saved will remain.",
            "Revoke", { revoke = null }) {
            revoke = null
            request {
                api.revokeShare(id, link.id)
                // Never re-enable a revoked URL if the following reload fails.
                links = null
                links = api.shares(id)
            }
        }
    }
}
