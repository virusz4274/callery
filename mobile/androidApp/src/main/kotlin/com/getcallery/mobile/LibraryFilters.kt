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
import java.time.*

private fun boundary(day: LocalDate, start: Boolean): String {
    val midnight = (if (start) day else day.plusDays(1)).atStartOfDay(ZoneId.systemDefault()).toInstant()
    return (if (start) midnight else midnight.minusMillis(1)).toString()
}

private fun String.localDate(): LocalDate = if (length == 10) LocalDate.parse(this)
    else Instant.parse(this).atZone(ZoneId.systemDefault()).toLocalDate()

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun LibraryFilters(initial: LibraryQuery, dismiss: () -> Unit, apply: (LibraryQuery) -> Unit) {
    var draft by remember { mutableStateOf(initial) }
    var tags by remember { mutableStateOf(initial.tags.joinToString("\n")) }
    var date by remember { mutableStateOf<Boolean?>(null) }
    val values = tags.lines().map { it.trim() }.filter { it.isNotEmpty() }.distinctBy { it.lowercase() }
    val start = draft.startDate?.localDate()
    val end = draft.endDate?.localDate()
    val validDates = start == null || end == null || start <= end
    val validTags = values.size <= 50 && values.all { it.length <= 64 && it.none(Char::isISOControl) }
    date?.let { first ->
        val selected = (if (first) start else end)?.atStartOfDay(ZoneOffset.UTC)?.toInstant()?.toEpochMilli()
        val picker = rememberDatePickerState(initialSelectedDateMillis = selected)
        DatePickerDialog(onDismissRequest = { date = null }, confirmButton = {
            TextButton({
                picker.selectedDateMillis?.let {
                    val value = boundary(Instant.ofEpochMilli(it).atZone(ZoneOffset.UTC).toLocalDate(), first)
                    draft = if (first) draft.copy(startDate = value) else draft.copy(endDate = value)
                }
                date = null
            }, enabled = picker.selectedDateMillis != null) { Text("Choose") }
        }, dismissButton = { TextButton({ date = null }) { Text("Cancel") } }) { DatePicker(picker) }
    }
    AlertDialog(onDismissRequest = dismiss, title = { Text("Filter recordings") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Show", fontWeight = FontWeight.SemiBold)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    listOf("active", "archived", "all").forEach { mode ->
                        FilterChip(draft.archiveState == mode, { draft = draft.copy(all = mode == "all", archived = mode == "archived") },
                            { Text(mode.replaceFirstChar { it.uppercase() }) })
                    }
                }
                if (!draft.byMeaning) {
                    Text("Sort by", fontWeight = FontWeight.SemiBold)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("newest", "oldest", "longest", "shortest").forEach { order ->
                            FilterChip(draft.sort == order, { draft = draft.copy(sort = order) },
                                { Text(order.replaceFirstChar { it.uppercase() }) })
                        }
                    }
                    FilterChip(draft.needsTranscription, { draft = draft.copy(needsTranscription = !draft.needsTranscription) },
                        { Text("Needs transcription") })
                } else Caption("AI search ranks results by relevance.")
                Text("Recording dates", fontWeight = FontWeight.SemiBold)
                listOf(true to start, false to end).forEach { (first, value) ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        OutlinedButton({ date = first }, Modifier.weight(1f)) {
                            Icon(Icons.Rounded.DateRange, null, Modifier.size(16.dp))
                            Spacer(Modifier.width(8.dp))
                            Text((if (first) "From   " else "To   ") + (value?.toString() ?: "Any date"))
                        }
                        if (value != null) Action(Icons.Rounded.Close, "Remove date", {
                            draft = if (first) draft.copy(startDate = null) else draft.copy(endDate = null)
                        })
                    }
                }
                if (!validDates) Text("Choose an end date on or after the start.", color = colors.error)
                Caption("Dates use ${ZoneId.systemDefault().id}.")
                OutlinedTextField(tags, { tags = it }, label = { Text("Match all tags") }, maxLines = 5,
                    isError = !validTags, supportingText = { Text("One per line, up to 50 tags of 64 characters each.") })
            }
        }, dismissButton = { TextButton(dismiss) { Text("Cancel") } },
        confirmButton = { Button({ apply(draft.copy(tags = values)) }, enabled = validDates && validTags) { Text("Apply") } })
}

@Composable
internal fun ViewPicker(model: AccountState, dismiss: () -> Unit) {
    var name by remember { mutableStateOf("") }
    val today = LocalDate.now()
    fun pick(query: LibraryQuery) { dismiss(); model.filter(query) }
    AlertDialog(onDismissRequest = dismiss, title = { Text("Saved views") }, text = {
        Column(Modifier.verticalScroll(rememberScrollState())) {
            Text("Collections", fontWeight = FontWeight.SemiBold)
            TextButton({ pick(LibraryQuery(startDate = boundary(today.minusDays(6), true), endDate = boundary(today, false))) }) { Text("Recent week") }
            TextButton({ pick(LibraryQuery(sort = "longest")) }) { Text("Longest calls") }
            TextButton({ pick(LibraryQuery(needsTranscription = true)) }) { Text("Needs transcription") }
            HorizontalDivider()
            Spacer(Modifier.height(14.dp))
            Text("On this device", fontWeight = FontWeight.SemiBold)
            model.views.forEach { view ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    TextButton({ pick(view.query) }, Modifier.weight(1f)) { Text(view.name) }
                    Action(Icons.Rounded.DeleteOutline, "Remove ${view.name}", { model.saveViews(model.views - view) })
                }
            }
            OutlinedTextField(name, { name = it.take(60) }, label = { Text("Name current view") }, singleLine = true)
            if (model.views.size >= 10) Caption("A new view replaces your oldest saved view.")
        }
    }, confirmButton = {
        Button({
            model.saveViews(listOf(SavedView(name.trim(), model.query)) + model.views.filterNot { it.name.equals(name.trim(), true) })
            dismiss()
        }, enabled = name.isNotBlank()) { Text("Save view") }
    }, dismissButton = { TextButton(dismiss) { Text("Close") } })
}
