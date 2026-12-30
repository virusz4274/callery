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

@Composable
internal fun FilesScreen(model: AccountState) {
    val path = model.folderPath
    var folder by remember(path) { mutableStateOf<Folder?>(null) }
    var cursor by remember(path) { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var retry by remember { mutableIntStateOf(0) }
    LaunchedEffect(path, cursor, retry) {
        busy = true
        failed = false
        try {
            val next = model.api.files(path.map { it.id }, cursor)
            folder = if (cursor == null) next else next.copy(items = (folder?.items.orEmpty() + next.items).distinctBy { it.id })
        } catch (e: Exception) { failed = true; model.report(e) }
        finally { busy = false }
    }
    Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        TextButton({ model.folderPath = emptyList() }) { Text("All files") }
        path.forEachIndexed { index, node ->
            Icon(Icons.Rounded.ChevronRight, null, Modifier.size(18.dp))
            TextButton({ model.folderPath = path.take(index + 1) }) { Text(node.name) }
        }
    }
    if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    key(path) {
        LazyColumn(contentPadding = PaddingValues(bottom = 24.dp)) {
            val current = folder
            if (current?.items?.isEmpty() == true) item {
                Empty(Icons.Rounded.FolderOff, if (current.folderExists) "Empty folder" else "Folder unavailable",
                    "Recordings appear here by caller, year and month.")
            }
            items(current?.items.orEmpty(), key = { it.id }) { node ->
                val id = node.recordingId
                if (node.type == "folder") LineItem(Icons.Rounded.Folder, node.name, onClick = { model.folderPath = path + node })
                else if (id != null) LineItem(Icons.Rounded.AudioFile, node.name,
                    listOfNotNull(node.size, dateLabel(node.lastModified)).joinToString("  ·  "),
                    { model.run { val call = model.api.recording(id)
                        if (model.tab == Tab.Files && path == model.folderPath && model.selected == null) model.selected = call
                    } })
            }
            if (failed) item { LineItem(Icons.Rounded.Refresh, "Try again", onClick = { retry++ }) }
            else if (current?.nextCursor != null) item {
                TextButton({ cursor = current.nextCursor }, Modifier.fillMaxWidth(), enabled = !busy) { Text("Show more") }
            }
        }
    }
}
