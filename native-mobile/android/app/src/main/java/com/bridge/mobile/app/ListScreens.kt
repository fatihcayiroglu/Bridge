package com.bridge.mobile.app

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.result.PickVisualMediaRequest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Email
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.Face
import com.bridge.core.DmFrom
import com.bridge.core.Found
import com.bridge.core.Profile
import com.bridge.core.Notices
import com.bridge.core.Opened
import com.bridge.core.Person
import com.bridge.core.Place
import com.bridge.core.SavedRow
import com.bridge.core.ServerRow
import com.bridge.mobile.Session
import kotlinx.coroutines.launch

/** Initials on a colour; the screen reader reads the name beside it, so this says nothing itself. */
@Composable
fun FaceView(face: Face, size: Int = 40) {
    val p = LocalPalette.current
    val colour = face.colour?.removePrefix("#")?.toLongOrNull(16)?.let { Color(0xFF000000 or it) } ?: p.chosen
    Box(
        Modifier.size(size.dp).clip(CircleShape).background(colour),
        contentAlignment = Alignment.Center,
    ) {
        Text(face.initials, color = p.text, style = MaterialTheme.typography.labelLarge)
    }
}

@Composable
private fun ListRow(title: String, face: Face?, detail: String? = null, unread: ULong = 0uL, marked: Boolean = false, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (face != null) FaceView(face)
        Column(Modifier.weight(1f)) {
            Text(
                title,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodyLarge,
                fontWeight = if (marked) FontWeight.Bold else null,
            )
            if (detail != null) {
                Text(detail, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (unread > 0uL) Badge { Text(if (unread > 99uL) "99+" else unread.toString()) }
        else if (marked) {
            val said = stringResource(R.string.channel_unread)
            Badge(Modifier.semantics { contentDescription = said })
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun Bar(title: String, back: (() -> Unit)?, session: Session, actions: @Composable () -> Unit = {}) {
    val link by session.link.collectAsStateWithLifecycle()
    TopAppBar(
        title = {
            Column {
                Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis)
                link.text()?.let { Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
        },
        navigationIcon = {
            if (back != null) {
                IconButton(onClick = back) {
                    Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = stringResource(R.string.back))
                }
            }
        },
        actions = { actions() },
    )
}

@Composable
fun HomeScreen(app: BridgeApplication, session: Session, me: Person, open: (Route) -> Unit) {
    var tab by rememberSaveable { mutableIntStateOf(0) }
    var joining by rememberSaveable { mutableStateOf(false) }
    var invite by rememberSaveable { mutableStateOf("") }
    val servers by session.servers.collectAsStateWithLifecycle()
    val opened by session.opened.collectAsStateWithLifecycle()
    LaunchedEffect(opened) {
        (opened as? Opened.Invite)?.let { link ->
            tab = 0
            invite = link.code
            joining = true
            session.followed()
        }
    }
    val directs by session.directs.collectAsStateWithLifecycle()
    LaunchedEffect(me.id) { session.loadHome() }
    Scaffold(
        topBar = {
            Bar(stringResource(R.string.app_name), back = null, session = session) {
                IconButton(onClick = { open(Route.Inbox) }) {
                    Icon(Icons.Filled.Notifications, contentDescription = stringResource(R.string.inbox))
                }
                IconButton(onClick = { open(Route.Settings) }) {
                    Icon(Icons.Filled.Settings, contentDescription = stringResource(R.string.settings))
                }
            }
        },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = tab == 0,
                    onClick = { tab = 0 },
                    icon = { Icon(Icons.Filled.Home, contentDescription = null) },
                    label = { Text(stringResource(R.string.servers)) },
                )
                NavigationBarItem(
                    selected = tab == 1,
                    onClick = { tab = 1 },
                    icon = { Icon(Icons.Filled.Email, contentDescription = null) },
                    label = { Text(stringResource(R.string.direct_messages)) },
                )
                NavigationBarItem(
                    selected = tab == 2,
                    onClick = { tab = 2 },
                    icon = { Icon(Icons.Filled.Person, contentDescription = null) },
                    label = { Text(stringResource(R.string.friends)) },
                )
            }
        },
    ) { padding ->
        if (tab == 2) {
            PeopleList(app.scope, session, Modifier.padding(padding))
        } else LazyColumn(Modifier.fillMaxSize().padding(padding)) {
            if (tab == 0) {
                item(key = "join") {
                    OutlinedButton(onClick = { invite = ""; joining = true }, modifier = Modifier.fillMaxWidth().padding(16.dp)) {
                        Text(stringResource(R.string.join_server))
                    }
                }
                items(servers, key = { it.id }) { server ->
                    ListRow(server.name, server.face, marked = server.unread) { open(Route.Server(server)) }
                }
            } else {
                items(directs, key = { it.place.toString() }) { direct ->
                    ListRow(direct.name, direct.face, unread = direct.unread) { open(Route.Talk(direct.place, direct.name)) }
                }
            }
        }
    }
    if (joining) {
        JoinDialog(invite, close = { joining = false }) { typed ->
            app.scope.launch { session.joinByInvite(typed)?.let { open(Route.Server(it)) } }
        }
    }
}

/** The code of an invite, or its link pasted whole; the server says whether it lets in. */
@Composable
private fun JoinDialog(start: String, close: () -> Unit, join: (String) -> Unit) {
    var typed by rememberSaveable(start) { mutableStateOf(start) }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.join_server)) },
        text = {
            OutlinedTextField(
                value = typed,
                onValueChange = { typed = it },
                label = { Text(stringResource(R.string.invite_field)) },
                singleLine = true,
            )
        },
        confirmButton = {
            Button(onClick = { close(); join(typed) }, enabled = typed.isNotBlank()) { Text(stringResource(R.string.join_server)) }
        },
        dismissButton = { TextButton(onClick = close) { Text(stringResource(R.string.cancel)) } },
    )
}

@Composable
fun ServerScreen(session: Session, server: ServerRow, open: (Route) -> Unit, back: () -> Unit) {
    val all by session.channels.collectAsStateWithLifecycle()
    val sections = all[server.id].orEmpty()
    LaunchedEffect(server.id) { session.loadChannels(server.id) }
    val scope = rememberCoroutineScope()
    var words by rememberSaveable(server.id) { mutableStateOf("") }
    // Null before a search; what the server found after it.
    var found by remember(server.id) { mutableStateOf<List<Found>?>(null) }
    var short by remember(server.id) { mutableStateOf(false) }
    var choosingNotices by remember(server.id) { mutableStateOf(false) }
    var menu by remember(server.id) { mutableStateOf(false) }
    var renaming by remember(server.id) { mutableStateOf(false) }
    var leaving by remember(server.id) { mutableStateOf(false) }
    val servers by session.servers.collectAsStateWithLifecycle()
    // The name as it is now, also after a rename here.
    val title = servers.find { it.id == server.id }?.name ?: server.name
    val context = LocalContext.current
    val search: () -> Unit = {
        short = words.trim().length < 2
        if (short) {
            found = null
        } else {
            scope.launch { found = session.search(server.id, words) }
        }
    }
    Scaffold(topBar = {
        Bar(title, back, session) {
            IconButton(onClick = { choosingNotices = true }) {
                Icon(Icons.Filled.Notifications, contentDescription = stringResource(R.string.notices_server))
            }
            IconButton(onClick = { menu = true }) {
                Icon(Icons.Filled.MoreVert, contentDescription = stringResource(R.string.settings))
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                // The link goes on only where the person picks it in the system's own list.
                DropdownMenuItem(text = { Text(stringResource(R.string.invite_people)) }, onClick = {
                    menu = false
                    scope.launch {
                        session.makeInvite(server.id)?.let { link ->
                            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, link)
                            context.startActivity(Intent.createChooser(send, null))
                        }
                    }
                })
                DropdownMenuItem(text = { Text(stringResource(R.string.events)) }, onClick = { menu = false; open(Route.Events(server.id, title)) })
                DropdownMenuItem(text = { Text(stringResource(R.string.bots_listed)) }, onClick = { menu = false; open(Route.Bots(server.id, title)) })
                if (server.mine) {
                    DropdownMenuItem(text = { Text(stringResource(R.string.server_name)) }, onClick = { menu = false; renaming = true })
                } else {
                    DropdownMenuItem(text = { Text(stringResource(R.string.server_leave)) }, onClick = { menu = false; leaving = true })
                }
            }
        }
    }) { padding ->
        LazyColumn(Modifier.fillMaxSize().padding(padding)) {
            item(key = "search") {
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = words,
                        onValueChange = { words = it; if (it.isBlank()) { found = null; short = false } },
                        label = { Text(stringResource(R.string.search_field)) },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
                        keyboardActions = KeyboardActions(onSearch = { search() }),
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(onClick = { search() }) { Text(stringResource(R.string.search)) }
                }
                if (short) Text(stringResource(R.string.search_short), modifier = Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (found?.isEmpty() == true) Text(stringResource(R.string.search_none), modifier = Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            items(found.orEmpty(), key = { "f:" + it.row.id }) { hit ->
                ListRow(hit.row.words, hit.row.face, detail = "# " + hit.channel + " · " + hit.row.author) {
                    open(Route.Talk(Place.Channel(server.id, hit.channelId), "# " + hit.channel))
                }
            }
            sections.forEach { section ->
                if (section.heading.isNotBlank()) {
                    item(key = "h:" + section.heading) {
                        Text(
                            section.heading.uppercase(),
                            style = MaterialTheme.typography.labelMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp).semantics { heading() },
                        )
                    }
                }
                items(section.channels, key = { it.id }) { channel ->
                    // Only what can be read and written here opens, the call and the world of a voice channel, and a
                    // stage; the rest is shown so the list is whole.
                    if (channel.kind == "voice") {
                        ListRow("🔊 " + channel.name, face = null, detail = stringResource(R.string.call_channel)) {
                            open(Route.Voice(server.id, channel.id, channel.name))
                        }
                    } else if (channel.kind == "stage") {
                        ListRow("🎙 " + channel.name, face = null, detail = stringResource(R.string.stage_channel)) {
                            open(Route.Stage(server.id, channel.id, channel.name))
                        }
                    } else if (channel.kind == "forum") {
                        ListRow("💬 " + channel.name, face = null, detail = channel.topic, marked = channel.unread) {
                            open(Route.Forum(channel.id, channel.name))
                        }
                    } else {
                        ListRow("# " + channel.name, face = null, detail = channel.topic, marked = channel.unread) {
                            if (channel.writes) open(Route.Talk(Place.Channel(server.id, channel.id), "# " + channel.name))
                        }
                    }
                }
            }
        }
    }
    if (choosingNotices) NoticesDialog(session, server.id) { choosingNotices = false }
    if (renaming) {
        var name by rememberSaveable(server.id) { mutableStateOf(title) }
        AlertDialog(
            onDismissRequest = { renaming = false },
            title = { Text(stringResource(R.string.server_name)) },
            text = { OutlinedTextField(name, { name = it.take(50) }, singleLine = true) },
            confirmButton = {
                Button(onClick = { scope.launch { if (session.renameServer(server.id, name)) renaming = false } }, enabled = name.isNotBlank()) {
                    Text(stringResource(R.string.save))
                }
            },
            dismissButton = { TextButton(onClick = { renaming = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    if (leaving) {
        AlertDialog(
            onDismissRequest = { leaving = false },
            text = { Text("${stringResource(R.string.server_leave)}: $title?") },
            confirmButton = {
                Button(onClick = {
                    leaving = false
                    scope.launch { if (session.leaveServer(server.id)) back() }
                }) { Text(stringResource(R.string.server_leave)) }
            },
            dismissButton = { TextButton(onClick = { leaving = false }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

/** How much this server tells the person; the server keeps it, so every device follows it. */
@Composable
private fun NoticesDialog(session: Session, serverId: String, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var chosen by remember(serverId) { mutableStateOf<Notices?>(null) }
    LaunchedEffect(serverId) { chosen = session.serverNotices(serverId) }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.notices_server)) },
        text = {
            Column {
                listOf(
                    Notices.EVERY to R.string.notices_every,
                    Notices.ONLY_MENTIONS to R.string.notices_mentions,
                    Notices.SILENT to R.string.notices_silent,
                ).forEach { (one, words) ->
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .heightIn(min = 48.dp)
                            .selectable(
                                selected = chosen == one,
                                enabled = chosen != null,
                                onClick = { scope.launch { if (session.setServerNotices(serverId, one)) chosen = one } },
                                role = Role.RadioButton,
                            ),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        RadioButton(selected = chosen == one, onClick = null)
                        Text(stringResource(words), modifier = Modifier.padding(start = 12.dp))
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

@Composable
fun SettingsScreen(app: BridgeApplication, session: Session, open: (Route) -> Unit, back: () -> Unit) {
    val look by app.look.collectAsStateWithLifecycle()
    var showSaved by rememberSaveable { mutableStateOf(false) }
    var showProfile by rememberSaveable { mutableStateOf(false) }
    val locking by app.lock.on.collectAsStateWithLifecycle()
    val activity = LocalContext.current as android.app.Activity
    val lockTitle = stringResource(R.string.app_lock_setting)
    Scaffold(topBar = { Bar(stringResource(R.string.settings), back, session) }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(stringResource(R.string.theme), style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
            Look.entries.forEach { one ->
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .selectable(selected = one == look, onClick = { app.choose(one) }, role = Role.RadioButton)
                        .padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(selected = one == look, onClick = null)
                    Text(stringResource(one.label()), modifier = Modifier.padding(start = 12.dp))
                }
            }
            OutlinedButton(onClick = { open(Route.LetIn) }, modifier = Modifier.padding(top = 24.dp)) {
                Text(stringResource(R.string.pair_enter))
            }
            OutlinedButton(onClick = { open(Route.Devices) }, modifier = Modifier.padding(top = 12.dp)) {
                Text(stringResource(R.string.sessions))
            }
            OutlinedButton(onClick = { open(Route.Security) }, modifier = Modifier.padding(top = 12.dp)) {
                Text(stringResource(R.string.security))
            }
            OutlinedButton(onClick = { open(Route.Packages) }, modifier = Modifier.padding(top = 12.dp)) {
                Text(stringResource(R.string.pkg_title))
            }
            OutlinedButton(onClick = { showProfile = true }, modifier = Modifier.padding(top = 24.dp)) {
                Text(stringResource(R.string.profile))
            }
            OutlinedButton(onClick = { showSaved = true }, modifier = Modifier.padding(top = 12.dp)) {
                Text(stringResource(R.string.saved))
            }
            if (app.lock.offered(activity)) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .padding(top = 12.dp)
                        .selectable(selected = locking, onClick = { app.lock.choose(activity, !locking, lockTitle) }, role = Role.Switch),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(lockTitle, modifier = Modifier.weight(1f))
                    Switch(checked = locking, onCheckedChange = null)
                }
            }
            Quiet()
            Button(onClick = { app.scope.launch { session.signOut() } }, modifier = Modifier.padding(top = 12.dp)) {
                Text(stringResource(R.string.sign_out))
            }
        }
    }
    if (showSaved) SavedDialog(session) { showSaved = false }
    if (showProfile) ProfileDialog(session) { showProfile = false }
}

/** This person's own profile and privacy; each change is the server's to take, and what it kept is shown. */
@Composable
private fun ProfileDialog(session: Session, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var kept by remember { mutableStateOf<Profile?>(null) }
    var name by rememberSaveable { mutableStateOf("") }
    var bio by rememberSaveable { mutableStateOf("") }
    var unreadable by remember { mutableStateOf(false) }
    var pronouns by rememberSaveable { mutableStateOf("") }
    val problem by session.problem.collectAsStateWithLifecycle()
    LaunchedEffect(Unit) {
        session.profile()?.let { kept = it; name = it.name; bio = it.bio; pronouns = it.pronouns }
    }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.profile)) },
        text = {
            val now = kept
            if (now == null) {
                Text(stringResource(R.string.loading))
            } else {
                LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    item {
                        // The profile's picture, from the phone's photos; the server checks it as any picture.
                        val context = LocalContext.current
                        val choose = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
                            if (uri == null) return@rememberLauncherForActivityResult
                            scope.launch {
                                val picture = withContext(Dispatchers.IO) { Pictures.read(context, uri) }
                                if (picture == null) {
                                    unreadable = true
                                } else {
                                    unreadable = false
                                    session.setProfilePicture(picture)?.let { kept = it }
                                }
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = {
                                choose.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                            }) { Text(stringResource(R.string.picture_choose)) }
                            if (now.picture != null) {
                                OutlinedButton(onClick = { scope.launch { session.setProfilePicture(null)?.let { kept = it } } }) {
                                    Text(stringResource(R.string.picture_remove))
                                }
                            }
                        }
                        if (unreadable) Text(stringResource(R.string.picture_bad), color = MaterialTheme.colorScheme.error)
                    }
                    item {
                        OutlinedTextField(name, { name = it }, label = { Text(stringResource(R.string.profile_name)) }, singleLine = true)
                    }
                    item {
                        OutlinedTextField(bio, { bio = it.take(180) }, label = { Text(stringResource(R.string.profile_bio)) }, minLines = 2)
                    }
                    item {
                        OutlinedTextField(pronouns, { pronouns = it.take(40) }, label = { Text(stringResource(R.string.profile_pronouns)) }, singleLine = true)
                    }
                    item {
                        Button(
                            onClick = { scope.launch { session.saveProfile(name, bio, pronouns)?.let { kept = it } } },
                            enabled = name.isNotBlank() && (name != now.name || bio != now.bio || pronouns != now.pronouns),
                        ) { Text(stringResource(R.string.save)) }
                    }
                    problem?.let { item { Text(it.text(), color = MaterialTheme.colorScheme.error) } }
                    item { Text(stringResource(R.string.dm_from), style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() }) }
                    items(listOf(DmFrom.EVERYONE to R.string.dm_everyone, DmFrom.FRIENDS to R.string.dm_friends, DmFrom.NOBODY to R.string.dm_nobody)) { (who, words) ->
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .selectable(
                                    selected = now.dmFrom == who,
                                    onClick = { scope.launch { session.setDmFrom(who)?.let { kept = it } } },
                                    role = Role.RadioButton,
                                ),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = now.dmFrom == who, onClick = null)
                            Text(stringResource(words), modifier = Modifier.padding(start = 12.dp))
                        }
                    }
                    item {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .selectable(
                                    selected = now.hidden,
                                    onClick = { scope.launch { session.setHidden(!now.hidden)?.let { kept = it } } },
                                    role = Role.Switch,
                                ),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(stringResource(R.string.profile_hidden), modifier = Modifier.weight(1f))
                            Switch(checked = now.hidden, onCheckedChange = null)
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

/** When a saved message is to be brought back to mind, or when it was. */
@Composable
private fun ReminderLine(row: SavedRow) {
    val format = remember { java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT) }
    val at = row.remindAt
    val was = row.remindedAt
    when {
        at != null -> Text(
            stringResource(R.string.reminder) + " · " + format.format(java.util.Date(at.toLong())),
            style = MaterialTheme.typography.labelSmall,
        )
        was != null -> Text(
            stringResource(R.string.reminded_at, format.format(java.util.Date(was.toLong()))),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

/** An hour, a day or a week from now; or no reminder where one is set. */
@Composable
private fun RemindButton(row: SavedRow, remind: (UInt?) -> Unit) {
    var open by remember(row.id) { mutableStateOf(false) }
    Box {
        TextButton(onClick = { open = true }, enabled = !row.unavailable) { Text(stringResource(R.string.remind)) }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
            for ((minutes, words) in listOf(60u to R.string.one_hour, 1_440u to R.string.one_day, 10_080u to R.string.seven_days)) {
                DropdownMenuItem(text = { Text(stringResource(words)) }, onClick = { open = false; remind(minutes) })
            }
            if (row.remindAt != null) {
                DropdownMenuItem(text = { Text(stringResource(R.string.remind_remove)) }, onClick = { open = false; remind(null) })
            }
        }
    }
}

/** The saved messages, newest first; each can be taken away from the list. */
@Composable
private fun SavedDialog(session: Session, close: () -> Unit) {
    val scope = rememberCoroutineScope()
    var rows by remember { mutableStateOf<List<SavedRow>?>(null) }
    LaunchedEffect(Unit) { rows = session.saved() }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.saved)) },
        text = {
            val shown = rows
            when {
                shown == null -> Text(stringResource(R.string.loading))
                shown.isEmpty() -> Text(stringResource(R.string.saved_empty))
                else -> LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    items(shown, key = { it.id }) { row ->
                        Column {
                            if (row.from.isNotEmpty()) Text(row.from, style = MaterialTheme.typography.titleSmall)
                            Text(
                                if (row.unavailable) stringResource(R.string.saved_unavailable) else row.preview,
                                maxLines = 4,
                                overflow = TextOverflow.Ellipsis,
                                color = if (row.unavailable) MaterialTheme.colorScheme.onSurfaceVariant else Color.Unspecified,
                            )
                            ReminderLine(row)
                            Row {
                                RemindButton(row) { minutes ->
                                    scope.launch { session.remindSaved(row.id, minutes)?.let { rows = it } }
                                }
                                TextButton(onClick = { scope.launch { if (session.unsave(row.id)) rows = session.saved() } }) {
                                    Text(stringResource(R.string.saved_remove))
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

private fun Look.label(): Int = when (this) {
    Look.System -> R.string.theme_system
    Look.Light -> R.string.theme_light
    Look.Dark -> R.string.theme_dark
    Look.Midnight -> R.string.theme_midnight
    Look.Aurora -> R.string.theme_aurora
    Look.Amoled -> R.string.theme_amoled
    Look.Contrast -> R.string.theme_contrast
}

/** The quiet hours of this phone: on or off, and from when until when (QuietHours). */
@Composable
private fun Quiet() {
    val context = LocalContext.current
    val kept = remember { QuietHours(context) }
    var on by remember { mutableStateOf(kept.on) }
    var from by remember { mutableStateOf(kept.from) }
    var until by remember { mutableStateOf(kept.until) }
    val clock = { minutes: Int -> String.format(java.util.Locale.ROOT, "%02d:%02d", minutes / 60, minutes % 60) }
    val pick = { start: Int, chosen: (Int) -> Unit ->
        android.app.TimePickerDialog(
            context,
            { _, hour, minute -> chosen(hour * 60 + minute) },
            start / 60,
            start % 60,
            android.text.format.DateFormat.is24HourFormat(context),
        ).show()
    }
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .padding(top = 12.dp)
            .selectable(selected = on, onClick = { on = !on; kept.set(on = on) }, role = Role.Switch),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(stringResource(R.string.quiet_hours), modifier = Modifier.weight(1f))
        Switch(checked = on, onCheckedChange = null)
    }
    if (on) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedButton(onClick = { pick(from) { from = it; kept.set(from = it) } }) {
                Text(stringResource(R.string.quiet_from, clock(from)))
            }
            OutlinedButton(onClick = { pick(until) { until = it; kept.set(until = it) } }) {
                Text(stringResource(R.string.quiet_until, clock(until)))
            }
        }
        Text(stringResource(R.string.quiet_about), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
