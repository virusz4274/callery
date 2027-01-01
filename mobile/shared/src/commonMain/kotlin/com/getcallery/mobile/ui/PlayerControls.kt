package com.getcallery.mobile.ui

import androidx.compose.foundation.*
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.getcallery.mobile.api.Recording
import com.getcallery.mobile.api.TranscriptHit
import com.getcallery.mobile.api.TranscriptSegment

@Composable
fun MiniPlayer(recording: Recording, playing: Boolean, loading: Boolean,
               open: () -> Unit, toggle: () -> Unit, close: () -> Unit) {
    Row(Modifier.fillMaxWidth().background(colors.primaryContainer).clickable(onClick = open)
        .padding(horizontal = 10.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Rounded.GraphicEq, null, Modifier.padding(horizontal = 10.dp), tint = colors.primary)
        Text(recording.title(), Modifier.weight(1f), color = colors.onPrimaryContainer, maxLines = 1,
            overflow = TextOverflow.Ellipsis, fontWeight = FontWeight.SemiBold)
        if (loading) CircularProgressIndicator(Modifier.padding(12.dp).size(22.dp), strokeWidth = 2.dp)
        else Action(if (playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
            if (playing) "Pause" else "Play", toggle)
        Action(Icons.Rounded.Close, "Stop playback", close)
    }
}

@Composable
fun PlayerControls(position: Long, duration: Long, playing: Boolean, loading: Boolean, rate: Float,
                   play: () -> Unit, seek: (Long) -> Unit, setRate: (Float) -> Unit) {
    var drag by remember { mutableStateOf<Float?>(null) }
    Surface(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 8.dp),
        color = colors.surfaceVariant, shape = cardShape) {
        Column(Modifier.padding(horizontal = 18.dp, vertical = 14.dp)) {
            val progress = drag ?: (position.toFloat() / duration.coerceAtLeast(1L)).coerceIn(0f, 1f)
            Slider(progress, { drag = it }, enabled = duration > 0,
                onValueChangeFinished = {
                    val target = drag
                    drag = null
                    if (target != null) seek((target * duration).toLong())
                })
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Caption(clockLabel((progress * duration).toLong() / 1000))
                Caption(clockLabel(duration / 1000))
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically) {
                Spacer(Modifier.width(46.dp))
                Action(Icons.Rounded.Replay10, "Back ten seconds", { seek((position - 10000).coerceAtLeast(0)) })
                FilledIconButton(play, Modifier.size(58.dp), enabled = !loading) {
                    if (loading) CircularProgressIndicator(Modifier.size(25.dp), strokeWidth = 2.dp)
                    else Icon(if (playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                        if (playing) "Pause" else "Play", Modifier.size(31.dp))
                }
                Action(Icons.Rounded.Forward10, "Forward ten seconds", {
                    seek((position + 10000).coerceAtMost(duration))
                }, enabled = duration > 0)
                val rates = listOf(1f, 1.25f, 1.5f, 2f, .75f)
                TextButton({ setRate(rates[(rates.indexOf(rate) + 1) % rates.size]) },
                    contentPadding = PaddingValues(0.dp), modifier = Modifier.width(48.dp)) {
                    Text("${rate.toString().removeSuffix(".0")}×", maxLines = 1)
                }
            }
        }
    }
}

@Composable
fun Passage(part: TranscriptSegment, selected: Boolean, hit: TranscriptHit? = null, play: (Long) -> Unit) {
    val time = part.start?.takeIf { it.isFinite() && it >= 0 }
    val link = if (time == null) Modifier else Modifier.clickable { play((time * 1000).toLong()) }
    Column(Modifier.fillMaxWidth().then(link).background(if (selected) colors.primaryContainer else colors.surface)
        .padding(horizontal = 22.dp, vertical = 12.dp)) {
        val label = listOfNotNull(part.speakerLabel ?: part.speakerId, time?.let { clockLabel(it.toLong()) })
            .joinToString("   ·   ")
        if (label.isNotEmpty()) Text(label, Modifier.padding(bottom = 5.dp), color = colors.primary,
            style = MaterialTheme.typography.labelLarge)
        if (hit != null && hit.start in part.text.indices && hit.end in (hit.start + 1)..part.text.length) {
            val highlight = SpanStyle(color = colors.onPrimary, background = colors.primary)
            Text(buildAnnotatedString {
                append(part.text)
                addStyle(highlight, hit.start, hit.end)
            }, lineHeight = 24.sp)
        } else Text(part.text, lineHeight = 24.sp)
    }
}
