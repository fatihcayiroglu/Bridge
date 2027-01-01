package com.bridge.mobile.app

import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.RadioButton
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.rememberCoroutineScope
import com.bridge.core.Notices
import android.content.ActivityNotFoundException
import android.content.Intent
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import com.bridge.core.messageLinks
import android.net.Uri
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.Call
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.Delivery
import com.bridge.core.Line
import com.bridge.core.MessageRow
import com.bridge.core.Place
import com.bridge.core.SealedStanding
import com.bridge.core.TalkView
import com.bridge.mobile.Session
import com.bridge.mobile.key
import com.bridge.mobile.shown
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.coroutines.launch

/** The reactions offered in one tap; any other can be sent from the desktop or the web for now. */
private val QUICK = listOf("👍", "❤️", "😂", "🎉", "😮", "😢")

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TalkScreen(scope: CoroutineScope, session: Session, place: Place, title: String, open: (Route) -> Unit, back: () -> Unit) {
    val talks by session.talks.collectAsStateWithLifecycle()
    val problem by session.problem.collectAsStateWithLifecycle()
    val link by session.link.collectAsStateWithLifecycle()
    var showChannelNotices by rememberSaveable { mutableStateOf(false) }
    val ringing by session.ring.collectAsStateWithLifecycle()
    val callContext = LocalContext.current
    // A call to the person of a direct conversation, with sound, or with pictures too (ring.rs).
    var withVideo by remember { mutableStateOf(false) }
    val ask = rememberCallAsk {
        val direct = place as? Place.Direct ?: return@rememberCallAsk
        scope.launch {
            if (withVideo) PhoneCodecs.tell(session)
            session.ringPerson(direct.userId, title, withVideo)
            if (session.ring.value != null) CallService.start(callContext, title)
        }
    }
    val talk = talks[place.key] ?: TalkView(emptyList(), loaded = false, loading = true, sealed = false, older = false, trouble = null, standing = null, kept = false)
    LaunchedEffect(place.key) {
        session.clearProblem()
        session.openTalk(place)
    }
    DisposableEffect(place.key) { onDispose { scope.launch { session.leaveTalk() } } }

    var words by rememberSaveable(place.key) { mutableStateOf("") }
    var answering by remember(place.key) { mutableStateOf<MessageRow?>(null) }
    var editing by remember(place.key) { mutableStateOf<MessageRow?>(null) }
    var chosen by remember(place.key) { mutableStateOf<MessageRow?>(null) }
    var sealedStep by remember(place.key) { mutableStateOf<String?>(null) }
    var showPinned by remember(place.key) { mutableStateOf(false) }
    var showPolls by remember(place.key) { mutableStateOf(false) }
    var showNotes by remember(place.key) { mutableStateOf(false) }
    var notice by remember(place.key) { mutableStateOf<Int?>(null) }
    val sealedHere = talk.sealed && talk.standing == SealedStanding.ACTIVE
    val list = rememberLazyListState()
    val newestFirst = talk.messages.asReversed()

    // At the top of what is loaded, the page before it.
    LaunchedEffect(place.key, talk.older) {
        snapshotFlow { list.layoutInfo.visibleItemsInfo.lastOrNull()?.index }
            .collect { last ->
                if (talk.older && !talk.loading && last != null && last >= newestFirst.size - 1) session.loadOlder(place)
            }
    }

    if (showChannelNotices && place is Place.Channel) {
        ChannelNoticesDialog(session, place.serverId, place.channelId) { showChannelNotices = false }
    }
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        link.text()?.let { Text(it, style = MaterialTheme.typography.labelSmall) }
                    }
                },
                navigationIcon = {
                    IconButton(onClick = back) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.back))
                    }
                },
                actions = {
                    // Encryption is for conversations between people, never for a server's channels (ADR-0016).
                    val step = when {
                        place is Place.Channel || !talk.loaded -> null
                        !talk.sealed -> "begin"
                        sealedHere && place is Place.Direct -> "code"
                        else -> null
                    }
                    if (place is Place.Channel) {
                        IconButton(onClick = { showPinned = true }) {
                            Icon(Icons.AutoMirrored.Filled.List, contentDescription = stringResource(R.string.pinned_messages))
                        }
                        IconButton(onClick = { showPolls = true }) {
                            Icon(Icons.Filled.CheckCircle, contentDescription = stringResource(R.string.polls))
                        }
                        IconButton(onClick = { showNotes = true }) {
                            Icon(Icons.Filled.Edit, contentDescription = stringResource(R.string.notes_tasks))
                        }
                        IconButton(onClick = { showChannelNotices = true }) {
                            Icon(Icons.Filled.Notifications, contentDescription = stringResource(R.string.notices_channel))
                        }
                    }
                    if (place is Place.Direct && ringing == null) {
                        IconButton(onClick = {
                            withVideo = false
                            ask.launch(callPermissions())
                        }) {
                            Icon(Icons.Filled.Call, contentDescription = stringResource(R.string.ring_start, title))
                        }
                        IconButton(onClick = {
                            withVideo = true
                            ask.launch(callPermissions())
                        }) {
                            Icon(VideoCallIcon, contentDescription = stringResource(R.string.ring_start_video, title))
                        }
                    }
                    if (step != null) {
                        IconButton(onClick = { sealedStep = step }) {
                            Icon(Icons.Filled.Lock, contentDescription = stringResource(if (step == "begin") R.string.sealed_begin else R.string.sealed_title))
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
            LazyColumn(
                state = list,
                reverseLayout = true,
                modifier = Modifier.weight(1f).fillMaxWidth(),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(vertical = 8.dp),
            ) {
                items(newestFirst, key = { it.id }) { m ->
                    // The answers to a message are a thread of its own; only a channel's messages have them.
                    val answers = if (place is Place.Channel && m.answers > 0u) { { open(Route.Thread(null, m.id, title)) } } else null
                    Message(m, session, onLong = { chosen = m }, onReact = { emoji -> scope.launch { session.react(place, m.id, emoji) } },
                        onRetry = { scope.launch { session.sendAgain(place, m.id) } }, onDiscard = { session.discard(place, m.id) }, onAnswers = answers)
                }
                if (talk.older) {
                    item(key = "older") {
                        TextButton(onClick = { scope.launch { session.loadOlder(place) } }, enabled = !talk.loading, modifier = Modifier.padding(8.dp)) {
                            Text(stringResource(if (talk.loading) R.string.loading else R.string.older))
                        }
                    }
                } else if (talk.loaded && talk.messages.isEmpty()) {
                    item(key = "empty") {
                        Text(stringResource(R.string.no_messages), modifier = Modifier.padding(24.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
            notice?.let {
                Text(stringResource(it), color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp).semantics { liveRegion = LiveRegionMode.Polite })
            }
            if (talk.kept) {
                // The server cannot be reached: this phone's own copy, as it was when last read here (kept.rs).
                Text(stringResource(R.string.talk_kept), color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp).semantics { liveRegion = LiveRegionMode.Polite })
            } else {
                (problem ?: talk.trouble?.shown())?.let {
                    Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp).semantics { liveRegion = LiveRegionMode.Polite })
                }
            }
            val composer: @Composable () -> Unit = {
                val context = LocalContext.current
                Composer(
                    sealed = talk.sealed,
                    // Pictures go to channels; not with an answer or an edit, which carry words only.
                    pictures = if (place !is Place.Channel || talk.sealed || editing != null || answering != null) null else {
                        { uris: List<Uri> ->
                            val text = words
                            scope.launch {
                                notice = R.string.pictures_sending
                                val read = withContext(Dispatchers.IO) { uris.mapNotNull { Pictures.read(context, it) } }
                                if (read.size < uris.size) {
                                    notice = R.string.picture_unreadable
                                } else {
                                    val done = session.sendPictures(place, read, text)
                                    notice = null
                                    if (done) words = ""
                                }
                            }
                        }
                    },
                    words = words,
                    onWords = { words = it },
                    answering = answering,
                    editing = editing,
                    cancel = { answering = null; editing = null; words = "" },
                    send = {
                        val text = words
                        val edit = editing
                        val answer = answering?.id
                        scope.launch {
                            val done = if (edit != null) session.edit(place, edit.id, text) else session.send(place, text, answer)
                            if (done) { words = ""; answering = null; editing = null }
                        }
                    },
                )
            }
            if (talk.sealed) SealedFoot(scope, session, place, talk, composer) else composer()
        }
    }

    if (showPinned && place is Place.Channel) PinnedDialog(scope, session, place) { showPinned = false }
    if (showPolls && place is Place.Channel) PollsDialog(scope, session, place.channelId) { showPolls = false }
    if (showNotes && place is Place.Channel) NotesDialog(scope, session, place.channelId) { showNotes = false }

    when (sealedStep) {
        "begin" -> BeginSealedDialog(scope, session, place) { sealedStep = null }
        "code" -> SafetyCodeDialog(scope, session, place, title) { sealedStep = null }
    }

    chosen?.let { m ->
        val clipboard = LocalClipboardManager.current
        val context = LocalContext.current
        ModalBottomSheet(onDismissRequest = { chosen = null }) {
            Column(
                Modifier.navigationBarsPadding().verticalScroll(rememberScrollState()).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                // Reactions and replies are not carried inside an encrypted conversation yet; they are not offered there.
                if (!talk.sealed) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    QUICK.forEach { emoji ->
                        TextButton(onClick = { chosen = null; scope.launch { session.react(place, m.id, emoji) } }) { Text(emoji) }
                    }
                }
                if (!talk.sealed) TextButton(onClick = { answering = m; editing = null; chosen = null }) { Text(stringResource(R.string.reply)) }
                if (m.line == Line.MESSAGE) TextButton(onClick = { clipboard.setText(AnnotatedString(m.words)); chosen = null }) { Text(stringResource(R.string.copy_text)) }
                // The words go on to another app only when this person picks it in the system's own list.
                if (m.line == Line.MESSAGE && m.words.isNotEmpty()) {
                    TextButton(onClick = {
                        chosen = null
                        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, m.words)
                        context.startActivity(Intent.createChooser(send, null))
                    }) { Text(stringResource(R.string.share_out)) }
                    remember(m.words) { messageLinks(m.words) }.forEach { link ->
                        TextButton(onClick = {
                            chosen = null
                            val view = Intent(Intent.ACTION_VIEW, Uri.parse(link))
                                .addCategory(Intent.CATEGORY_BROWSABLE)
                            try {
                                context.startActivity(view)
                            } catch (_: ActivityNotFoundException) {
                                notice = R.string.world_err_failed
                            } catch (_: SecurityException) {
                                notice = R.string.world_err_failed
                            }
                        }) { Text(link, maxLines = 2, overflow = TextOverflow.Ellipsis) }
                    }
                }
                // An encrypted message is not kept by the server in words it can read, so it is not saved there.
                if (!talk.sealed && m.delivery is Delivery.Sent && m.line == Line.MESSAGE) {
                    TextButton(onClick = {
                        chosen = null
                        scope.launch {
                            notice = when (session.save(place, m.id)) {
                                true -> R.string.saved_added
                                false -> R.string.saved_already
                                null -> null
                            }
                        }
                    }) { Text(stringResource(R.string.save_for_later)) }
                }
                if (place is Place.Channel && m.delivery is Delivery.Sent && m.line == Line.MESSAGE) {
                    TextButton(onClick = { chosen = null; open(Route.Thread(null, m.id, title)) }) { Text(stringResource(R.string.reply_in_thread)) }
                }
                if (place is Place.Channel && m.delivery is Delivery.Sent) {
                    TextButton(onClick = { chosen = null; scope.launch { session.pin(place, m.id, pinned = true) } }) { Text(stringResource(R.string.pin)) }
                }
                if (m.mine && m.delivery is Delivery.Sent && m.line == Line.MESSAGE && (place is Place.Channel || sealedHere)) {
                    TextButton(onClick = { editing = m; answering = null; words = m.words; chosen = null }) { Text(stringResource(R.string.edit)) }
                    TextButton(onClick = { chosen = null; scope.launch { session.delete(place, m.id) } }) {
                        Text(stringResource(R.string.delete), color = MaterialTheme.colorScheme.error)
                    }
                }
            }
        }
    }
}

/** The pinned messages of a channel, newest first; each can be unpinned where the server lets this person. */
@Composable
private fun PinnedDialog(scope: CoroutineScope, session: Session, place: Place.Channel, close: () -> Unit) {
    var rows by remember(place.channelId) { mutableStateOf<List<MessageRow>?>(null) }
    LaunchedEffect(place.channelId) { rows = session.pinned(place) }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.pinned_messages)) },
        text = {
            val shown = rows
            when {
                shown == null -> Text(stringResource(R.string.loading))
                shown.isEmpty() -> Text(stringResource(R.string.pins_empty))
                else -> LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(shown, key = { it.id }) { m ->
                        Column {
                            Text(m.author, style = MaterialTheme.typography.titleSmall)
                            Text(m.words, maxLines = 4, overflow = TextOverflow.Ellipsis)
                            TextButton(onClick = {
                                scope.launch { if (session.pin(place, m.id, pinned = false)) rows = session.pinned(place) }
                            }) { Text(stringResource(R.string.unpin)) }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun Message(m: MessageRow, session: Session, onLong: () -> Unit, onReact: (String) -> Unit, onRetry: () -> Unit, onDiscard: () -> Unit, onAnswers: (() -> Unit)?) {
    val p = LocalPalette.current
    val haptic = LocalHapticFeedback.current
    val time = remember(m.at) { DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(m.at.toLong())) }
    Row(
        Modifier
            .fillMaxWidth()
            .combinedClickable(onClick = {}, onLongClick = { haptic.performHapticFeedback(HapticFeedbackType.LongPress); onLong() })
            .padding(horizontal = 12.dp, vertical = if (m.first) 6.dp else 1.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (m.first) FaceView(m.face, 36) else Spacer(Modifier.width(36.dp))
        Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
            if (m.first) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(m.author, style = MaterialTheme.typography.titleSmall, color = p.strong)
                    Text(time, style = MaterialTheme.typography.labelSmall, color = p.muted)
                }
            }
            m.quote?.let { q ->
                Box(Modifier.padding(vertical = 2.dp).background(p.raised, RoundedCornerShape(6.dp)).padding(6.dp)) {
                    Text("${q.name}: ${q.words}", maxLines = 2, overflow = TextOverflow.Ellipsis, color = p.muted, style = MaterialTheme.typography.bodySmall)
                }
            }
            when (m.line) {
                Line.DELETED -> Text(stringResource(R.string.message_deleted), color = p.muted, style = MaterialTheme.typography.bodySmall)
                Line.UNREADABLE -> Text(stringResource(R.string.sealed_unreadable), color = p.warn, style = MaterialTheme.typography.bodySmall)
                Line.MESSAGE -> if (m.words.isNotEmpty()) Text(m.words, color = p.text)
            }
            m.attached?.let { a -> AttachmentView(a, session) }
            if (m.edited) Text(stringResource(R.string.edited), style = MaterialTheme.typography.labelSmall, color = p.muted)
            when (val d = m.delivery) {
                Delivery.Sent -> {}
                Delivery.Sending -> Text(stringResource(R.string.sending), style = MaterialTheme.typography.labelSmall, color = p.muted)
                Delivery.Waiting -> Text(stringResource(R.string.waiting_for_line), style = MaterialTheme.typography.labelSmall, color = p.warn)
                is Delivery.Failed -> Row(verticalAlignment = Alignment.CenterVertically) {
                    Text("${stringResource(R.string.failed)} ${d.why.shown().text()}", style = MaterialTheme.typography.labelSmall, color = p.bad, modifier = Modifier.weight(1f, fill = false))
                    TextButton(onClick = onRetry) { Text(stringResource(R.string.retry)) }
                    TextButton(onClick = onDiscard) { Text(stringResource(R.string.discard)) }
                }
            }
            if (m.reactions.isNotEmpty()) {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    m.reactions.forEach { r ->
                        FilterChip(selected = r.mine, onClick = { onReact(r.emoji) }, label = { Text("${r.emoji} ${r.count}") })
                    }
                }
            }
            onAnswers?.let { TextButton(onClick = it) { Text(stringResource(R.string.reply_count, m.answers.toString())) } }
        }
    }
}

@Composable
private fun Composer(
    sealed: Boolean,
    pictures: ((List<Uri>) -> Unit)?,
    words: String,
    onWords: (String) -> Unit,
    answering: MessageRow?,
    editing: MessageRow?,
    cancel: () -> Unit,
    send: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(8.dp)) {
        val about = editing?.let { stringResource(R.string.edit) } ?: answering?.let { "${stringResource(R.string.replying)}: ${it.author}" }
        if (about != null) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(about, style = MaterialTheme.typography.labelMedium, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                IconButton(onClick = cancel) {
                    Icon(Icons.Filled.Close, contentDescription = stringResource(if (editing != null) R.string.cancel else R.string.cancel_reply))
                }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            pictures?.let { PictureButton(enabled = true, onPictures = it) }
            OutlinedTextField(
                value = words,
                onValueChange = onWords,
                placeholder = { Text(stringResource(if (sealed) R.string.sealed_write else R.string.composer)) },
                modifier = Modifier.weight(1f),
                maxLines = 6,
            )
            IconButton(onClick = send, enabled = words.isNotBlank()) {
                Icon(Icons.AutoMirrored.Filled.Send, contentDescription = stringResource(if (editing != null) R.string.save else R.string.send))
            }
        }
    }
}

/** A channel's own rule of notices, or its server's (A10); the server keeps it for every device of the person. */
@Composable
private fun ChannelNoticesDialog(session: Session, serverId: String, channelId: String, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var known by remember(channelId) { mutableStateOf(false) }
    var chosen by remember(channelId) { mutableStateOf<Notices?>(null) }
    LaunchedEffect(channelId) {
        val (read, notices) = session.channelNotices(serverId, channelId)
        known = read
        chosen = notices
    }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.notices_channel)) },
        text = {
            Column {
                listOf(
                    null to R.string.notices_as_server,
                    Notices.EVERY to R.string.notices_every,
                    Notices.ONLY_MENTIONS to R.string.notices_mentions,
                    Notices.SILENT to R.string.notices_silent,
                ).forEach { (one, words) ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .selectable(
                                selected = known && chosen == one,
                                enabled = known,
                                onClick = { scope.launch { if (session.setChannelNotices(channelId, one)) chosen = one } },
                                role = Role.RadioButton,
                            ),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(selected = known && chosen == one, onClick = null)
                        Text(stringResource(words), modifier = Modifier.padding(start = 12.dp))
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}
