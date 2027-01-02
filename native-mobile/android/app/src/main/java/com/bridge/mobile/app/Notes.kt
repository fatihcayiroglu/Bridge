package com.bridge.mobile.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import com.bridge.core.NotesView
import com.bridge.core.PageEditStatus
import com.bridge.core.PageView
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * The pages and tasks of a channel (A7): the pages are read and written, together with whoever else types in them at
 * the same moment (rust/bridge-mobile/src/page_edit.rs); the tasks are added and ticked off.
 */
@Composable
internal fun NotesDialog(scope: CoroutineScope, session: Session, channelId: String, close: () -> Unit) {
    var notes by remember(channelId) { mutableStateOf<NotesView?>(null) }
    var loaded by remember(channelId) { mutableStateOf(false) }
    var newTask by remember(channelId) { mutableStateOf("") }
    var reading by remember(channelId) { mutableStateOf<PageView?>(null) }
    var readingId by remember(channelId) { mutableStateOf<String?>(null) }
    var writing by remember(channelId) { mutableStateOf<String?>(null) }
    LaunchedEffect(channelId) {
        notes = session.notes(channelId)
        loaded = true
    }
    val writingId = writing
    if (writingId != null) {
        PageWriter(scope, session, channelId, writingId) {
            writing = null
            // The page as it is now, with what was written.
            scope.launch { session.page(channelId, writingId)?.let { reading = it } }
        }
        return
    }
    val page = reading
    if (page != null) {
        AlertDialog(
            onDismissRequest = { reading = null },
            title = { Text(page.title) },
            text = { Text(page.text, modifier = Modifier.verticalScroll(rememberScrollState())) },
            confirmButton = { TextButton(onClick = { reading = null }) { Text(stringResource(R.string.close)) } },
            dismissButton = {
                val id = readingId
                if (notes?.mayWrite == true && id != null) {
                    TextButton(onClick = { reading = null; writing = id }) { Text(stringResource(R.string.edit)) }
                }
            },
        )
        return
    }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.notes_tasks)) },
        text = {
            val shown = notes
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (!loaded) {
                    Text(stringResource(R.string.loading))
                } else if (shown != null) {
                    Text(stringResource(R.string.tasks), style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
                    if (shown.tasks.isEmpty()) Text(stringResource(R.string.no_tasks), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    val due = remember { DateFormat.getDateInstance(DateFormat.MEDIUM) }
                    for (task in shown.tasks) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(
                                checked = task.done,
                                enabled = shown.mayWrite,
                                onCheckedChange = { done -> scope.launch { session.tickTask(channelId, task, done)?.let { notes = it } } },
                            )
                            Column {
                                Text(task.title)
                                task.due?.let {
                                    Text(
                                        stringResource(R.string.due_date) + ": " + due.format(Date(it.toLong())),
                                        style = MaterialTheme.typography.labelSmall,
                                    )
                                }
                            }
                        }
                    }
                    if (shown.mayWrite) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            OutlinedTextField(
                                value = newTask,
                                onValueChange = { newTask = it },
                                label = { Text(stringResource(R.string.task_title)) },
                                singleLine = true,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = {
                                val title = newTask
                                scope.launch {
                                    session.addTask(channelId, title)?.let {
                                        notes = it
                                        newTask = ""
                                    }
                                }
                            }, enabled = newTask.isNotBlank()) { Text(stringResource(R.string.task_add)) }
                        }
                    }
                    Text(stringResource(R.string.pages), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 8.dp).semantics { heading() })
                    if (shown.pages.isEmpty()) Text(stringResource(R.string.no_pages), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    for (head in shown.pages) {
                        Text(
                            head.title,
                            color = MaterialTheme.colorScheme.primary,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable(role = Role.Button) {
                                    scope.launch {
                                        readingId = head.id
                                        reading = session.page(channelId, head.id)
                                    }
                                }
                                .padding(vertical = 6.dp),
                        )
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

/**
 * Writing a page: what is typed goes at once (the core sends it a moment later), what others type comes in where the
 * field is not waiting on a change of its own, and the caret stays next to its letter.
 */
@Composable
private fun PageWriter(scope: CoroutineScope, session: Session, channelId: String, pageId: String, close: () -> Unit) {
    val edit by session.pageEdit.collectAsState()
    var field by remember(pageId) { mutableStateOf(TextFieldValue("")) }
    var title by remember(pageId) { mutableStateOf("") }
    // The text this field and the core last agreed on: what others type is taken in only from there.
    var known by remember(pageId) { mutableStateOf<String?>(null) }
    var unsent by remember(pageId) { mutableStateOf(false) }
    val typed = remember(pageId) { Channel<TextFieldValue>(Channel.CONFLATED) }
    LaunchedEffect(pageId) {
        if (!session.openPage(channelId, pageId)) {
            close()
            return@LaunchedEffect
        }
        session.pageEdit.value?.let {
            field = TextFieldValue(it.text)
            title = it.title
            known = it.text
        }
        // One change at a time, always the newest: the core answers with what others typed meanwhile.
        for (value in typed) {
            val now = session.editPage(value.text, value.selection.start) ?: continue
            if (field.text == value.text) {
                if (now.text != value.text) {
                    field = TextFieldValue(now.text, TextRange((now.caret?.toInt() ?: now.text.length).coerceIn(0, now.text.length)))
                }
                known = now.text
            }
        }
    }
    LaunchedEffect(edit?.text) {
        val now = edit ?: return@LaunchedEffect
        if (known != null && field.text == known && now.text != known) {
            val caret = (now.caret?.toInt() ?: field.selection.start).coerceIn(0, now.text.length)
            field = TextFieldValue(now.text, TextRange(caret))
            known = now.text
        }
    }
    val done: () -> Unit = {
        scope.launch {
            val was = edit?.title
            if (title.isNotBlank() && title != was) session.retitlePage(title)
            val left = session.closePage()
            if (left != null && left.pending > 0u) unsent = true else close()
        }
    }
    if (unsent) {
        AlertDialog(
            onDismissRequest = close,
            text = { Text(stringResource(R.string.page_not_sent)) },
            confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
        )
        return
    }
    AlertDialog(
        onDismissRequest = done,
        title = {
            OutlinedTextField(
                value = title,
                onValueChange = { title = it },
                label = { Text(stringResource(R.string.page_title)) },
                singleLine = true,
                enabled = edit?.mayWrite == true,
                modifier = Modifier.fillMaxWidth(),
            )
        },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                OutlinedTextField(
                    value = field,
                    onValueChange = { next ->
                        val changed = next.text != field.text
                        field = next
                        if (changed) typed.trySend(next)
                    },
                    label = { Text(stringResource(R.string.page_text)) },
                    enabled = edit?.mayWrite == true,
                    minLines = 8,
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    stringResource(
                        when (edit?.status) {
                            PageEditStatus.SENDING -> R.string.page_saving
                            PageEditStatus.OFFLINE -> R.string.offline_waiting
                            PageEditStatus.REFUSED -> R.string.page_refused
                            PageEditStatus.TOO_LONG -> R.string.page_too_long
                            PageEditStatus.TITLE_TAKEN -> R.string.page_title_taken
                            PageEditStatus.GONE -> R.string.page_gone
                            PageEditStatus.ERROR -> R.string.page_failed
                            else -> R.string.saved
                        },
                    ),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                )
                Text(stringResource(R.string.page_together), style = MaterialTheme.typography.labelSmall)
                // D10-04-05: where the others writing in this page are, by line and column.
                val others = edit?.others.orEmpty()
                if (others.isNotEmpty()) {
                    Text(stringResource(R.string.page_others_here), style = MaterialTheme.typography.labelSmall)
                    others.forEach { other ->
                        Text(
                            stringResource(R.string.page_caret_at, other.name, other.line.toString(), other.column.toString()),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = done) { Text(stringResource(R.string.close)) } },
    )
}
