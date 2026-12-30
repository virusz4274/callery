package com.getcallery.mobile.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.abs
import kotlin.math.sin

private val light = lightColorScheme(
    primary = Color(0xFF0058E8), onPrimary = Color.White,
    primaryContainer = Color(0xFFE7F0FF), onPrimaryContainer = Color(0xFF053984),
    secondaryContainer = Color(0xFFDFEBFF), onSecondaryContainer = Color(0xFF053984),
    surfaceContainerHigh = Color.White, surfaceContainerHighest = Color(0xFFDCE5F5),
    background = Color(0xFFFAFBFF), surface = Color(0xFFFAFBFF),
    onBackground = Color(0xFF101C32), onSurface = Color(0xFF101C32),
    onSurfaceVariant = Color(0xFF506179), surfaceVariant = Color(0xFFEDF1F8),
    outline = Color(0xFF7889A3), outlineVariant = Color(0xFFDCE3EF),
    tertiary = Color(0xFF006E57), tertiaryContainer = Color(0xFFDAF5EC)
)
private val dark = darkColorScheme(
    primary = Color(0xFF9FC5FF), onPrimary = Color(0xFF002E71),
    primaryContainer = Color(0xFF15386A), onPrimaryContainer = Color(0xFFD4E7FF),
    secondaryContainer = Color(0xFF1C4073), onSecondaryContainer = Color(0xFFDAE8FF),
    surfaceContainerHigh = Color(0xFF17243A), surfaceContainerHighest = Color(0xFF2C4160),
    background = Color(0xFF0B1321), surface = Color(0xFF0B1321),
    onBackground = Color(0xFFE4EDFF), onSurface = Color(0xFFE4EDFF),
    onSurfaceVariant = Color(0xFFA9BBD3), surfaceVariant = Color(0xFF1B2A40),
    outlineVariant = Color(0xFF2B3A51), tertiary = Color(0xFF71D9BE), tertiaryContainer = Color(0xFF123F37)
)

val colors: ColorScheme @Composable get() = MaterialTheme.colorScheme
val cardShape = RoundedCornerShape(20.dp)

@Composable
fun CalleryTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (isSystemInDarkTheme()) dark else light, content = content)
}

@Composable
fun Heading(title: String, modifier: Modifier = Modifier, actions: @Composable RowScope.() -> Unit = {}) {
    Row(modifier.fillMaxWidth().padding(start = 22.dp, end = 12.dp, top = 12.dp, bottom = 12.dp),
        verticalAlignment = Alignment.CenterVertically) {
        Text(title, Modifier.weight(1f), fontSize = 30.sp, lineHeight = 36.sp,
            fontWeight = FontWeight.Bold, letterSpacing = (-1).sp)
        actions()
    }
}

@Composable
fun Label(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier.padding(start = 22.dp, top = 20.dp, bottom = 8.dp, end = 16.dp),
        color = colors.onSurfaceVariant, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
}

@Composable
fun Caption(text: String, modifier: Modifier = Modifier, maxLines: Int = Int.MAX_VALUE) {
    Text(text, modifier, color = colors.onSurfaceVariant, fontSize = 14.sp, lineHeight = 20.sp,
        maxLines = maxLines, overflow = TextOverflow.Ellipsis)
}

@Composable
fun Action(icon: ImageVector, label: String, click: () -> Unit, enabled: Boolean = true) {
    IconButton(onClick = click, enabled = enabled) { Icon(icon, contentDescription = label) }
}

@Composable
fun LineItem(icon: ImageVector, title: String, description: String? = null, onClick: (() -> Unit)? = null,
             trailing: @Composable (() -> Unit)? = null) {
    Row(Modifier.fillMaxWidth().then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
        .padding(horizontal = 22.dp, vertical = 13.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        Icon(icon, null, tint = colors.primary, modifier = Modifier.size(23.dp))
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = FontWeight.Medium)
            if (description != null) Caption(description, Modifier.padding(top = 3.dp))
        }
        if (trailing != null) trailing()
        else if (onClick != null) Icon(Icons.Rounded.ChevronRight, null, tint = colors.onSurfaceVariant)
    }
}

@Composable
fun Empty(icon: ImageVector, title: String, body: String, action: String? = null, click: () -> Unit = {}) {
    Column(Modifier.padding(horizontal = 24.dp, vertical = 28.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Icon(icon, null, modifier = Modifier.size(36.dp), tint = colors.primary)
        Text(title, fontSize = 21.sp, fontWeight = FontWeight.Bold)
        Caption(body)
        if (action != null) FilledTonalButton(onClick = click) { Text(action) }
    }
}

/** Decorative voice motif. Playback uses the player's real timeline. */
@Composable
fun VoiceMark(modifier: Modifier) {
    val blue = colors.primary
    Canvas(modifier) {
        val count = 69
        val step = size.width / count
        repeat(count) { index ->
            val t = (index + .5f) / count
            val x = size.width * t
            val gap = 50.dp.toPx()
            if (abs(x - center.x) < gap) return@repeat
            val side = ((abs(x - center.x) - gap) / (center.x - gap)).coerceIn(0f, 1f)
            val envelope = .17f + .82f * sin(side * 3.14159f)
            val amplitude = .035f + envelope * (.22f + .6f * abs(sin(18f*t))) *
                (.38f + .62f * abs(sin(66f*t + .3f)))
            val h = size.height * amplitude / 2
            drawLine(Color(0xFF39B8FF).let { androidx.compose.ui.graphics.lerp(it, blue, envelope) },
                Offset(x, center.y - h), Offset(x, center.y + h), step * .6f, StrokeCap.Round)
        }
    }
}
