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
import androidx.core.net.toUri
import androidx.compose.ui.platform.LocalContext

// Notification links may come from external integrations. Only open known native destinations.
private fun AccountState.openNotice(context: android.content.Context, link: String?) {
    if (link == null || !link.startsWith("/") || link.startsWith("//")) return
    val uri = link.toUri()
    when (uri.path) {
        "/recordings" -> {
            val id = uri.getQueryParameter("id")
            if (id == null) navigate(Tab.Library)
            else if (id.matches(Regex("[a-fA-F0-9]{24}"))) run {
                val call = api.recording(id)
                if (tab == Tab.Inbox && selected == null) selected = call
            }
        }
        "/transcription", "/transcription/import" -> navigate(Tab.Transcription)
        "/contacts" -> navigate(Tab.Contacts)
        "/files" -> navigate(Tab.Files, true)
        "/upload" -> navigate(Tab.Backup, true)
        "/settings" -> when (uri.getQueryParameter("tab")) {
            "billing" -> navigate(Tab.Plan, true)
            "export" -> openWebExport(context, uri.getQueryParameter("exportId"))
            "notifications" -> navigate(Tab.Alerts, true)
            "processing" -> navigate(Tab.Processing, true)
            "sources" -> navigate(Tab.Contacts)
            else -> navigate(Tab.Settings)
        }
    }
}

@Composable
internal fun InboxScreen(model: AccountState) = Access(model, "notifications:manage") {
    val context = LocalContext.current
    var inbox by remember { mutableStateOf<Inbox?>(null) }
    var cursor by remember { mutableStateOf<String?>(null) }
    var retry by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var confirm by remember { mutableStateOf(false) }
    fun display(value: Inbox) {
        inbox = value
        model.unread = value.unreadCount
        if (value.unreadCount == 0) AlertWorker.dismiss(context)
    }
    LaunchedEffect(cursor, retry) {
        busy = true
        failed = false
        try {
            val next = model.api.inbox(cursor)
            display(if (cursor == null) next else next.copy(notifications =
                (inbox?.notifications.orEmpty() + next.notifications).distinctBy { it.id }))
        } catch (e: Exception) { failed = true; model.report(e) }
        finally { busy = false }
    }
    fun read(notice: Notice? = null) {
        val current = inbox ?: return
        if (busy) return
        if (notice?.isRead == true) { model.openNotice(context, notice.link); return }
        busy = true
        model.run {
            try {
                model.api.markRead(notice?.id)
                display(current.copy(unreadCount = if (notice == null) 0 else (current.unreadCount - 1).coerceAtLeast(0),
                    notifications = current.notifications.map {
                        if (notice == null || it.id == notice.id) it.copy(isRead = true) else it
                    }))
                model.openNotice(context, notice?.link)
            } finally { busy = false }
        }
    }
    if (confirm) Confirm("Clear notifications?", "This removes all notifications for this account on every device.", "Clear",
        { confirm = false }) {
        confirm = false
        busy = true
        model.run {
            try { model.api.clearInbox(); display(Inbox(emptyList(), 0)) }
            finally { busy = false }
        }
    }
    Column {
        Row(Modifier.fillMaxWidth().padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            TextButton({ read() }, enabled = !busy && model.unread > 0) { Text("Mark all read") }
            Spacer(Modifier.weight(1f))
            Action(Icons.Rounded.Refresh, "Refresh", { cursor = null; retry++ }, !busy)
            Action(Icons.Rounded.DeleteOutline, "Clear notifications", { confirm = true }, !busy && !inbox?.notifications.isNullOrEmpty())
            Action(Icons.Rounded.Settings, "Notification settings", { model.navigate(Tab.Alerts, true) })
        }
        if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        LazyColumn(contentPadding = PaddingValues(bottom = 20.dp)) {
            items(inbox?.notifications.orEmpty(), key = { it.id }) { notice ->
                Column(Modifier.fillMaxWidth().clickable(enabled = !busy) { read(notice) }
                    .background(if (notice.isRead) colors.surface else colors.primaryContainer)
                    .padding(horizontal = 22.dp, vertical = 16.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                    Text(notice.title, fontWeight = if (notice.isRead) FontWeight.Medium else FontWeight.Bold)
                    Text(notice.message, style = MaterialTheme.typography.bodyMedium)
                    Caption((if (notice.isRead) "" else "Unread  ·  ") + dateLabel(notice.createdAt))
                }
                HorizontalDivider(color = colors.outlineVariant)
            }
            if (failed) item { LineItem(Icons.Rounded.Refresh, "Try again", onClick = { retry++ }) }
            else if (inbox?.notifications?.isEmpty() == true) item {
                Empty(Icons.Rounded.NotificationsNone, "You’re up to date", "New account and recording updates appear here.")
            } else if (inbox?.nextCursor != null) item {
                TextButton({ cursor = inbox?.nextCursor }, Modifier.fillMaxWidth(), enabled = !busy) { Text("Show older notifications") }
            }
        }
    }
}
