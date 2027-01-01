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
import androidx.activity.compose.BackHandler
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.getcallery.mobile.sync.BackupStatus

private val roots = listOf(
    Tab.Home to Icons.Rounded.Home, Tab.Library to Icons.Rounded.LibraryMusic,
    Tab.Contacts to Icons.Rounded.People, Tab.Transcription to Icons.Rounded.GraphicEq,
    Tab.Settings to Icons.Rounded.Settings,
)

@Composable
internal fun AccountScreen(model: AccountState, savingRecording: Boolean, saveRecording: (RecordingFileRequest) -> Unit) {
    val status by model.status.collectAsStateWithLifecycle()
    val snack = remember { SnackbarHostState() }
    val scroll = rememberLazyListState()
    val saved = rememberSaveableStateHolder()
    val detail = model.selected
    val player = model.player
    val now = player.item
    val tab = model.tab
    val parent = roots.any { it.first == tab }
    LifecycleResumeEffect(model) {
        model.resume()
        onPauseOrDispose {}
    }
    LaunchedEffect(model) { model.messages.collect { snack.showSnackbar(it) } }
    LaunchedEffect(model.query) { scroll.scrollToItem(0) }
    BackHandler(detail != null || tab != Tab.Home) { model.back() }
    Scaffold(
        contentWindowInsets = WindowInsets.safeDrawing,
        snackbarHost = { SnackbarHost(snack) },
        bottomBar = {
            Column(Modifier.navigationBarsPadding()) {
                if (now != null && now.id != detail?.id && (tab != Tab.Home || detail != null)) {
                    MiniPlayer(now, player.playing, player.loading,
                        open = { model.selected = now }, toggle = player::toggle, close = player::stop)
                }
                if (detail == null && parent) {
                    HorizontalDivider(color = colors.outlineVariant)
                    val width = LocalWindowInfo.current.containerSize.width
                    val compact = with(LocalDensity.current) { width.toDp() < 370.dp * fontScale }
                    NavigationBar(containerColor = colors.surface, windowInsets = WindowInsets(0)) {
                        roots.forEach { (destination, icon) ->
                            val label = if (compact && destination == Tab.Library) "Calls" else destination.label
                            NavigationBarItem(
                                selected = tab == destination,
                                onClick = { model.navigate(destination) },
                                icon = { Icon(icon, null) },
                                label = { Text(label, fontSize = 11.sp, letterSpacing = 0.sp, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                                colors = NavigationBarItemDefaults.colors(
                                    indicatorColor = colors.primaryContainer, selectedIconColor = colors.primary,
                                    selectedTextColor = colors.primary, unselectedTextColor = colors.onSurfaceVariant,
                                    unselectedIconColor = colors.onSurfaceVariant)
                            )
                        }
                    }
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(padding).imePadding(), contentAlignment = Alignment.TopCenter) {
            Column(Modifier.widthIn(max = 720.dp).fillMaxSize()) {
                if (detail != null) key(detail.id) { RecordingScreen(model, detail, savingRecording, saveRecording) }
                else saved.SaveableStateProvider(tab.name) {
                    if (!parent) BackTitle(tab.label, model::back)
                    when (tab) {
                        Tab.Home -> HomeScreen(model, status)
                        Tab.Library -> LibraryScreen(model, status, scroll)
                        Tab.Contacts -> ContactsScreen(model)
                        Tab.Transcription -> TranscriptionScreen(model)
                        Tab.Backup -> BackupScreen(model, status)
                        Tab.Settings -> SettingsScreen(model, status)
                        Tab.Inbox -> InboxScreen(model)
                        Tab.Files -> FilesScreen(model)
                        Tab.Plan -> UsageScreen(model)
                        Tab.Export -> Access(model, "archive:export", "recordings:read", "recordings:download") { ExportScreen(model) }
                        else -> Access(model, "account:settings") { PreferencesScreen(model, tab) }
                    }
                }
            }
        }
    }
}

@Composable
internal fun Access(model: AccountState, vararg needed: String, content: @Composable () -> Unit) {
    if (needed.all { it in model.me.scopes }) content()
    else {
        val context = LocalContext.current
        Empty(Icons.Rounded.Lock, "Permission needed",
            "Sign in with the same account to review access. Your backup queue stays on this device.",
            "Review permissions") { model.reviewPermissions(context) }
    }
}

@Composable
internal fun BackTitle(title: String, back: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
        Action(Icons.AutoMirrored.Rounded.ArrowBack, "Back", back)
        Text(title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
internal fun CallRow(model: AccountState, call: Recording, local: Boolean, options: (@Composable () -> Unit)? = null) {
    val current = model.player.item?.id == call.id
    RecordingRow(call, if (options == null) dateLabel(call.recordedAt) else shortDate(call.recordedAt), current, model.player.playing, local,
        { model.selected = call }, { if (current) model.player.toggle() else model.play(call) }, options)
}

@Composable
private fun HomeScreen(model: AccountState, status: BackupStatus) {
    val recent = model.recent
    val player = model.player
    val resume = player.item ?: model.bookmark?.first
    LaunchedEffect(player.item?.id) { if (player.item == null) model.refreshBookmark() }
    LazyColumn(contentPadding = PaddingValues(bottom = 24.dp)) {
        item {
            Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 12.dp, top = 10.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Image(painterResource(R.drawable.wordmark), "Callery", Modifier.width(122.dp).height(34.dp))
                Spacer(Modifier.weight(1f))
                Action(Icons.Rounded.Search, "Search recordings", { model.navigate(Tab.Library) })
                IconButton({ model.navigate(Tab.Inbox, true) }, Modifier.semantics { contentDescription = "Notifications" }) {
                    BadgedBox(badge = { if (model.unread > 0) Badge { Text(model.unread.toString()) } }) {
                        Icon(Icons.Rounded.Notifications, null)
                    }
                }
            }
        }
        if (resume != null) item {
            val position = if (player.item != null) player.position else model.bookmark?.second ?: 0L
            val length = if (player.item != null) player.duration else (resume.duration * 1000).toLong()
            Surface(onClick = { model.selected = resume }, modifier = Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 8.dp),
                shape = cardShape, color = colors.primary) {
                Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(if (player.playing) "Now playing" else "Continue listening", style = MaterialTheme.typography.labelLarge)
                            Text(resume.title(), fontSize = 22.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        FilledIconButton({ if (player.item == null) model.play(resume, position) else player.toggle() },
                            colors = IconButtonDefaults.filledIconButtonColors(containerColor = colors.onPrimary, contentColor = colors.primary)) {
                            Icon(if (player.playing) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                                if (player.playing) "Pause" else "Resume")
                        }
                        if (player.item != null) Action(Icons.Rounded.Close, "Stop playback", player::stop)
                    }
                    if (length > 0) LinearProgressIndicator(progress = { (position.toFloat() / length).coerceIn(0f, 1f) },
                        modifier = Modifier.fillMaxWidth(), color = colors.onPrimary, trackColor = colors.onPrimary.copy(alpha = .25f))
                    Text("${clockLabel(position / 1000)}  /  ${clockLabel(length / 1000)}", style = MaterialTheme.typography.labelMedium)
                }
            }
        }
        model.dashboard?.let { stats -> item {
            Row(Modifier.fillMaxWidth().padding(horizontal = 22.dp, vertical = 10.dp), horizontalArrangement = Arrangement.SpaceBetween) {
                listOf("Recordings" to stats.totalRecordings, "This month" to stats.newThisMonth,
                    "Avg. duration" to clockLabel(stats.avgDuration)).forEach { (title, count) ->
                    Column {
                        Text(count.toString(), fontWeight = FontWeight.Bold, style = MaterialTheme.typography.headlineSmall)
                        Caption(title)
                    }
                }
            }
        } }
        if ("recordings:upload" in model.me.scopes) item {
            BackupSummary(status) { model.navigate(Tab.Backup, true) }
        }
        item {
            Row(Modifier.fillMaxWidth().padding(start = 22.dp, end = 10.dp, top = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Recent calls", Modifier.weight(1f), style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                TextButton({ model.filter(LibraryQuery()); model.navigate(Tab.Library) }) { Text("See all") }
            }
            if (model.loading && recent == null) LinearProgressIndicator(Modifier.fillMaxWidth())
            model.libraryError?.takeIf { model.query == LibraryQuery() }?.let {
                LineItem(Icons.Rounded.CloudOff, it, onClick = { model.load() })
            }
        }
        if (recent?.recordings?.isEmpty() == true) item {
            Empty(Icons.Rounded.Headphones, "No recordings yet", "Back up a recording or import past calls from Transcribe.")
        }
        items(recent?.recordings.orEmpty().take(6), key = { it.id }) { call ->
            CallRow(model, call, status.files.any { it.recordingId == call.id })
        }
        item {
            HorizontalDivider(color = colors.outlineVariant)
            LineItem(Icons.Rounded.Folder, "Browse files", "By caller, year and month", { model.navigate(Tab.Files, true) })
            LineItem(Icons.Rounded.GraphicEq, "Transcription", "Review unprocessed calls and batches", { model.navigate(Tab.Transcription) })
        }
    }
}
