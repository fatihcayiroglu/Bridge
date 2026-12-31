package com.bridge.mobile.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Card
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.MessageRow
import com.bridge.core.PostRow
import com.bridge.core.ThreadView
import com.bridge.mobile.Session
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * The posts of a forum channel (A7), pinned ones first; a post is opened as a thread, and a new one begun with a
 * title and, where wanted, a first message. The forum shows moderation controls only with the server's permission.
 */
@Composable
fun ForumScreen(session: Session, channelId: String, name: String, open: (Route) -> Unit, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    var posts by remember(channelId) { mutableStateOf<List<PostRow>?>(null) }
    var loaded by remember(channelId) { mutableStateOf(false) }
    var writing by remember(channelId) { mutableStateOf(false) }
    var busy by remember(channelId) { mutableStateOf(false) }
    suspend fun reload() {
        posts = session.forum(channelId)
        loaded = true
    }
    fun manage(action: suspend () -> Boolean) {
        if (busy || writing) return
        busy = true
        scope.launch {
            try {
                if (action()) reload()
            } finally {
                busy = false
            }
        }
    }
    LaunchedEffect(channelId) { reload() }
    Scaffold(topBar = {
        Bar("💬 $name", back, session) {
            IconButton(enabled = !busy, onClick = { writing = true }) {
                Icon(Icons.Filled.Add, contentDescription = stringResource(R.string.forum_new_post))
            }
        }
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            problem?.let {
                Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite })
            }
            val shown = posts
            when {
                !loaded -> Text(stringResource(R.string.loading), modifier = Modifier.padding(16.dp))
                shown == null -> Column(Modifier.padding(16.dp)) {
                    Text(stringResource(R.string.forum_load_failed))
                    TextButton(enabled = !busy, onClick = { manage { true } }) {
                        Text(stringResource(R.string.retry))
                    }
                }
                shown.isEmpty() -> Text(stringResource(R.string.forum_empty), modifier = Modifier.padding(16.dp))
                else -> LazyColumn(
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(shown, key = { it.threadId }) { post ->
                        PostCard(post, busy, onOpen = { open(Route.Thread(post.threadId, null, post.title)) },
                            pin = { manage { session.setPostPinned(post.threadId, !post.pinned) } },
                            lock = { manage { session.setPostLocked(post.threadId, !post.locked) } })
                    }
                }
            }
        }
    }
    if (writing) {
        NewPostDialog(close = { writing = false }) { title, text ->
            scope.launch {
                session.newPost(channelId, title, text)?.let { made ->
                    writing = false
                    posts = session.forum(channelId)
                    open(Route.Thread(made.threadId, null, made.title))
                }
            }
        }
    }
}

@Composable
private fun PostCard(post: PostRow, busy: Boolean, onOpen: () -> Unit, pin: () -> Unit, lock: () -> Unit) {
    val time = remember(post.last) { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(post.last.toLong())) }
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.fillMaxWidth().clickable(enabled = !busy, role = Role.Button, onClick = onOpen).padding(12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(post.title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
            val marks = listOfNotNull(
                stringResource(R.string.forum_pinned).takeIf { post.pinned },
                stringResource(R.string.forum_locked).takeIf { post.locked },
            ) + post.tags
            if (marks.isNotEmpty()) Text(marks.joinToString(" · "), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
            if (post.start.isNotEmpty()) Text(post.start, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                stringResource(R.string.reply_count, post.answers.toString()) + " · " + time,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (post.canManage) {
            Row(Modifier.padding(horizontal = 8.dp)) {
                TextButton(enabled = !busy, onClick = pin, modifier = Modifier.weight(1f)) {
                    Text(if (post.pinned) stringResource(R.string.unpin) else stringResource(R.string.pin))
                }
                TextButton(enabled = !busy, onClick = lock, modifier = Modifier.weight(1f)) {
                    Text(if (post.locked) stringResource(R.string.forum_unlock) else stringResource(R.string.forum_lock))
                }
            }
        }
    }
}

@Composable
private fun NewPostDialog(close: () -> Unit, make: (String, String) -> Unit) {
    var title by rememberSaveable { mutableStateOf("") }
    var text by rememberSaveable { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.forum_new_post)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(title, { title = it }, label = { Text(stringResource(R.string.forum_post_title)) }, singleLine = true)
                OutlinedTextField(text, { text = it }, label = { Text(stringResource(R.string.forum_first_message)) }, minLines = 3)
            }
        },
        confirmButton = {
            TextButton(onClick = { make(title, text) }, enabled = title.isNotBlank()) { Text(stringResource(R.string.forum_create_post)) }
        },
        dismissButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

/**
 * A thread (A7): the answers to a message, begun on first use, or a forum post. What is written in it is read oldest
 * first and answered; a locked thread is only read.
 */
@Composable
fun ThreadScreen(session: Session, route: Route.Thread, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    var thread by remember(route) { mutableStateOf<ThreadView?>(null) }
    var loaded by remember(route) { mutableStateOf(false) }
    var words by rememberSaveable(route.threadId, route.messageId) { mutableStateOf("") }
    LaunchedEffect(route) {
        session.clearProblem()
        thread = route.messageId?.let { session.answersTo(it) } ?: route.threadId?.let { session.thread(it) }
        loaded = true
    }
    val shown = thread
    // The answers to a message are named for where they were said; a post by its own title.
    val name = if (route.messageId != null) "${stringResource(R.string.thread_title)} · ${route.name}" else shown?.title?.takeIf { it.isNotEmpty() } ?: route.name
    Scaffold(topBar = { Bar(name, back, session) }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
            problem?.let {
                Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite })
            }
            if (!loaded) Text(stringResource(R.string.loading), modifier = Modifier.padding(16.dp))
            if (shown != null) {
                LazyColumn(Modifier.weight(1f), contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    items(shown.rows, key = { it.id }) { row -> Answer(row, session) }
                }
                if (shown.locked) {
                    Text(stringResource(R.string.forum_locked), color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(16.dp))
                } else {
                    Row(Modifier.padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        OutlinedTextField(
                            value = words,
                            onValueChange = { words = it },
                            label = { Text(stringResource(R.string.reply_in_thread)) },
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = {
                            val said = words
                            scope.launch {
                                session.answerIn(shown.threadId, said)?.let {
                                    thread = it
                                    words = ""
                                }
                            }
                        }, enabled = words.isNotBlank()) { Text(stringResource(R.string.send)) }
                    }
                }
            }
        }
    }
}

@Composable
private fun Answer(row: MessageRow, session: Session) {
    val time = remember(row.at) { DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(row.at.toLong())) }
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        FaceView(row.face, 32)
        Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(row.author, style = MaterialTheme.typography.titleSmall)
                Text(time, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (row.words.isNotEmpty()) Text(row.words)
            row.attached?.let { AttachmentView(it, session) }
        }
    }
}
