package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.FriendRow
import com.bridge.core.Presence
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/** Friends, the requests to the person and the people they blocked (NATIVE-PARITY A6, A10). */
@Composable
fun PeopleList(scope: CoroutineScope, session: Session, modifier: Modifier = Modifier) {
    val people by session.people.collectAsStateWithLifecycle()
    val problem by session.problem.collectAsStateWithLifecycle()
    var name by rememberSaveable { mutableStateOf("") }
    var sent by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) { session.loadPeople() }

    fun ask() {
        val typed = name.trim()
        if (typed.isEmpty()) return
        scope.launch {
            sent = session.askFriend(typed)
            if (sent) name = ""
        }
    }

    LazyColumn(modifier.fillMaxSize()) {
        item(key = "add") {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(stringResource(R.string.add_friend), style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(
                        value = name,
                        onValueChange = { name = it; sent = false },
                        label = { Text(stringResource(R.string.friend_name)) },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(onSend = { ask() }),
                        modifier = Modifier.weight(1f),
                    )
                    Button(onClick = { ask() }, enabled = name.isNotBlank()) { Text(stringResource(R.string.friend_send)) }
                }
                if (sent) {
                    Text(stringResource(R.string.friend_sent), modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                }
                problem?.let {
                    Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                }
            }
        }
        item(key = "pending") { Heading(stringResource(R.string.friends_pending, people.asking.size.toString())) }
        if (people.loaded && people.asking.isEmpty()) {
            item(key = "pending-none") { Quiet(stringResource(R.string.friends_pending_none)) }
        }
        items(people.asking, key = { "ask:" + it.requestId }) { ask ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                FaceView(ask.person.face)
                Text(ask.person.name, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                TextButton(onClick = { scope.launch { session.answerFriend(ask.requestId, false) } }) {
                    Text(stringResource(R.string.friend_decline))
                }
                Button(onClick = { scope.launch { session.answerFriend(ask.requestId, true) } }) {
                    Text(stringResource(R.string.friend_accept))
                }
            }
        }
        item(key = "friends") { Heading(stringResource(R.string.friends)) }
        if (people.loaded && people.friends.isEmpty()) {
            item(key = "friends-none") { Quiet(stringResource(R.string.friends_none)) }
        }
        items(people.friends, key = { "friend:" + it.person.id }) { friend -> FriendItem(scope, session, friend) }
        if (people.blocked.isNotEmpty()) {
            item(key = "blocked") { Heading(stringResource(R.string.blocked_users)) }
            items(people.blocked, key = { "blocked:" + it.userId }) { row ->
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    row.person?.let { FaceView(it.face) }
                    Text(row.person?.name ?: row.userId, Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    OutlinedButton(onClick = { scope.launch { session.unblock(row.userId) } }) { Text(stringResource(R.string.unblock)) }
                }
            }
        }
    }
}

@Composable
private fun FriendItem(scope: CoroutineScope, session: Session, friend: FriendRow) {
    var menu by remember { mutableStateOf(false) }
    val presence = friend.presence.text()
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp, end = 4.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        FaceView(friend.person.face)
        Column(Modifier.weight(1f)) {
            Text(friend.person.name, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyLarge)
            val detail = if (friend.status.isEmpty()) presence else "$presence · ${friend.status}"
            Text(detail, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Box {
            IconButton(onClick = { menu = true }) {
                Icon(Icons.Filled.MoreVert, contentDescription = friend.person.name)
            }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.friend_remove)) },
                    onClick = { menu = false; scope.launch { session.removeFriend(friend.person.id) } },
                )
                DropdownMenuItem(
                    text = { Text(stringResource(R.string.block_user)) },
                    onClick = { menu = false; scope.launch { session.block(friend.person.id) } },
                )
            }
        }
    }
}

@Composable
private fun Heading(text: String) {
    Text(
        text.uppercase(),
        style = MaterialTheme.typography.labelMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp).semantics { heading() },
    )
}

@Composable
private fun Quiet(text: String) {
    Text(text, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
}

@Composable
fun Presence.text(): String = when (this) {
    Presence.ONLINE -> stringResource(R.string.presence_online)
    Presence.IDLE -> stringResource(R.string.presence_idle)
    Presence.BUSY -> stringResource(R.string.presence_dnd)
    Presence.OFFLINE -> stringResource(R.string.presence_offline)
}
