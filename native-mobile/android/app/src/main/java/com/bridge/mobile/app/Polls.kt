package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.bridge.core.PollRow
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * The polls of a channel (A7): each answer with how many chose it and this account's own choice, a vote given, changed
 * or taken back where the poll allows it. Making a poll stays on the web and the desktop.
 */
@Composable
internal fun PollsDialog(scope: CoroutineScope, session: Session, channelId: String, close: () -> Unit) {
    var rows by remember(channelId) { mutableStateOf<List<PollRow>?>(null) }
    var loaded by remember(channelId) { mutableStateOf(false) }
    LaunchedEffect(channelId) {
        rows = session.polls(channelId)
        loaded = true
    }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.polls)) },
        text = {
            val shown = rows
            when {
                !loaded -> Text(stringResource(R.string.loading))
                shown.isNullOrEmpty() -> Text(stringResource(R.string.polls_none))
                else -> LazyColumn(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    items(shown, key = { it.id }) { poll ->
                        PollCard(poll, vote = { choice ->
                            scope.launch { session.vote(channelId, poll.id, choice)?.let { rows = it } }
                        }, takeBack = {
                            scope.launch { session.unvote(channelId, poll.id)?.let { rows = it } }
                        })
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

@Composable
private fun PollCard(poll: PollRow, vote: (String) -> Unit, takeBack: () -> Unit) {
    val voted = poll.choices.any { it.mine }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(poll.question, style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
        if (poll.several) Text(stringResource(R.string.poll_several), style = MaterialTheme.typography.labelSmall)
        for (choice in poll.choices) {
            val count = stringResource(R.string.poll_votes, choice.votes.toString())
            val mine = if (choice.mine) " · " + stringResource(R.string.poll_mine) else ""
            FilterChip(
                selected = choice.mine,
                enabled = poll.mayVote,
                onClick = { vote(choice.id) },
                label = { Text("${choice.words} — $count$mine") },
                modifier = Modifier.fillMaxWidth(),
            )
        }
        val closes = poll.closes
        when {
            poll.closed -> Text(stringResource(R.string.poll_closed), color = MaterialTheme.colorScheme.onSurfaceVariant)
            closes != null -> {
                val date = DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(Date(closes.toLong()))
                Text(stringResource(R.string.poll_ends, date), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
        if (voted && !poll.closed) {
            if (poll.changeable) {
                TextButton(onClick = takeBack) { Text(stringResource(R.string.poll_take_back)) }
            } else if (!poll.several) {
                Text(stringResource(R.string.poll_fixed), style = MaterialTheme.typography.labelSmall)
            }
        }
    }
}
