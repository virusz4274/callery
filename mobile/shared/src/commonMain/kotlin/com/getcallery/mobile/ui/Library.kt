package com.getcallery.mobile.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.getcallery.mobile.api.Recording
import com.getcallery.mobile.sync.BackupStatus

fun Recording.title() = listOf(contactName, phoneNumber, displayName, fileName)
    .firstOrNull { !it.isNullOrBlank() && !it.equals("Unknown", ignoreCase = true) } ?: fileName

fun clockLabel(seconds: Long): String {
    val value = seconds.coerceAtLeast(0)
    val min = value / 60
    val prefix = if (min >= 60) "${min / 60}:" else ""
    return prefix + (min % 60).toString().padStart(2, '0') + ":" + (value % 60).toString().padStart(2, '0')
}

fun sizeLabel(bytes: Long): String {
    if (bytes < 1024) return "$bytes B"
    val (unit, divisor) = when {
        bytes >= 1L shl 30 -> "GiB" to (1L shl 30)
        bytes >= 1L shl 20 -> "MiB" to (1L shl 20)
        else -> "KiB" to 1024L
    }
    return "${bytes/divisor}.${bytes%divisor*10/divisor} $unit"
}

@Composable
fun RecordingRow(item: Recording, date: String, active: Boolean, playing: Boolean,
                 local: Boolean, open: () -> Unit, toggle: () -> Unit, options: (@Composable () -> Unit)? = null) {
    val title = item.title()
    Row(Modifier.fillMaxWidth().clickable(onClick = open).padding(start = 20.dp, end = 10.dp, top = 11.dp, bottom = 11.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(13.dp)) {
        Box(Modifier.size(46.dp).background(if (active) colors.primary else colors.primaryContainer, CircleShape),
            contentAlignment = Alignment.Center) {
            if (active || title.firstOrNull()?.isLetter() != true)
                Icon(if (active) Icons.Rounded.GraphicEq else Icons.Rounded.Phone, null,
                    tint = if (active) colors.onPrimary else colors.onPrimaryContainer)
            else Text(title.first().uppercase(), fontSize = 19.sp, color = colors.onPrimaryContainer, fontWeight = FontWeight.Medium)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (item.isStarred) Icon(Icons.Rounded.Star, "Starred", Modifier.padding(end = 4.dp).size(17.dp), tint = colors.primary)
                Text(title, color = if (active) colors.primary else colors.onSurface, maxLines = 1,
                    overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (local) Icon(Icons.Rounded.OfflinePin, "On device", Modifier.padding(end = 5.dp).size(16.dp), tint = colors.tertiary)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Caption(date)
                    if (item.duration > 0) Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Rounded.Timer, "Duration", Modifier.size(14.dp), tint = colors.onSurfaceVariant)
                        Spacer(Modifier.width(4.dp))
                        Caption(clockLabel(item.duration.toLong()))
                    }
                }
            }
            item.matches.firstOrNull()?.let { Caption(it.text, maxLines = 3) }
            val state = when {
                item.processingStatus?.state == "running" || item.transcriptionStatus == "processing" -> "Processing"
                item.processingStatus?.state in listOf("failed", "needs_review") || item.transcriptionStatus == "failed" -> "Needs review"
                else -> null
            }
            val labels = listOfNotNull("Archived".takeIf { item.isArchived }, state) + item.tags.map { "#$it" }
            if (labels.isNotEmpty()) Text(labels.joinToString("  "), color = colors.primary,
                style = MaterialTheme.typography.labelMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        val pause = active && playing
        Action(if (pause) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
            if (pause) "Pause $title" else "Play $title", toggle)
        options?.invoke()
    }
}

@Composable
fun BackupSummary(status: BackupStatus, click: () -> Unit) {
    val blocked = status.error != null || status.files.any { it.state == "Needs attention" }
    val title = when {
        status.folder == null -> "Set up automatic backup"
        status.paused -> "Backup paused"
        blocked -> "Check your backup"
        status.scanning -> "Checking for new recordings"
        status.pending > 0 -> "${status.pending} waiting for backup"
        else -> "Automatic backup is on"
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 8.dp)
        .background(colors.primaryContainer, cardShape).clickable(onClick = click).padding(17.dp),
        horizontalArrangement = Arrangement.spacedBy(13.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(if (blocked) Icons.Rounded.ErrorOutline else Icons.Rounded.CloudUpload, null,
            Modifier.size(26.dp), tint = colors.primary)
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = FontWeight.SemiBold, color = colors.onPrimaryContainer)
            Caption(status.folder ?: "Choose where your phone saves calls.", Modifier.padding(top = 3.dp), maxLines = 2)
        }
        Icon(Icons.Rounded.ChevronRight, null, tint = colors.primary)
    }
}
