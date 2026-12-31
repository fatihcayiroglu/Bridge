package com.bridge.mobile.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Badge
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.InboxFilter
import com.bridge.core.InboxRow
import com.bridge.core.InboxView
import com.bridge.mobile.Session
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * Mentions, replies and direct messages that wait for this account (A7). Opening one reads it and goes to where it
 * was said; everything can be read at once.
 */
@Composable
fun InboxScreen(session: Session, open: (Route) -> Unit, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    var filter by remember { mutableStateOf(InboxFilter.ALL) }
    var view by remember { mutableStateOf<InboxView?>(null) }
    var loaded by remember { mutableStateOf(false) }
    LaunchedEffect(filter) {
        view = session.inbox(filter)
        loaded = true
    }
    Scaffold(topBar = {
        Bar(stringResource(R.string.inbox), back, session) {
            TextButton(
                onClick = { scope.launch { session.inboxRead(null, filter)?.let { view = it } } },
                enabled = view?.rows?.isNotEmpty() == true,
            ) { Text(stringResource(R.string.inbox_read_all)) }
        }
    }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Row(
                Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val counts = view
                for ((choice, words, count) in listOf(
                    Triple(InboxFilter.ALL, R.string.inbox_all, counts?.all),
                    Triple(InboxFilter.MENTIONS, R.string.inbox_mentions, counts?.mentions),
                    Triple(InboxFilter.REPLIES, R.string.inbox_replies, counts?.replies),
                    Triple(InboxFilter.DIRECTS, R.string.inbox_directs, counts?.directs),
                )) {
                    val shown = stringResource(words) + (count?.takeIf { it > 0uL }?.let { " $it" } ?: "")
                    FilterChip(selected = filter == choice, onClick = { filter = choice }, label = { Text(shown) })
                }
            }
            problem?.let {
                Text(
                    it.text(),
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            val rows = view?.rows
            when {
                !loaded -> Text(stringResource(R.string.loading), modifier = Modifier.padding(16.dp))
                rows != null && rows.isEmpty() -> Text(stringResource(R.string.inbox_none), modifier = Modifier.padding(16.dp))
                rows != null -> LazyColumn {
                    items(rows, key = { it.id }) { row ->
                        InboxLine(row) {
                            scope.launch {
                                session.inboxRead(row.id, filter)?.let { view = it }
                                row.place?.let { place -> open(Route.Talk(place, row.saidIn ?: row.who)) }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun InboxLine(row: InboxRow, onOpen: () -> Unit) {
    val time = remember(row.at) { DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(row.at.toLong())) }
    Row(
        Modifier
            .fillMaxWidth()
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        FaceView(row.face)
        Column(Modifier.weight(1f)) {
            Text(listOfNotNull(row.who.ifBlank { null }, row.saidIn).joinToString(" · "), maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleSmall)
            if (row.words.isNotBlank()) Text(row.words, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(time, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (row.unread > 1uL) Badge { Text(row.unread.toString()) }
    }
}
