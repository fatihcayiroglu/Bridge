package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.bridge.core.PollRow
import com.bridge.mobile.Session
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

/**
 * The polls of a channel (A7): each answer with how many chose it and this account's own choice, a vote given, changed
 * or taken back where the poll allows it. New polls use the same channel permissions.
 */
@Composable
internal fun PollsDialog(scope: CoroutineScope, session: Session, channelId: String, close: () -> Unit) {
    var rows by remember(channelId) { mutableStateOf<List<PollRow>?>(null) }
    var loaded by remember(channelId) { mutableStateOf(false) }
    var creating by remember(channelId) { mutableStateOf(false) }
    var voting by remember(channelId) { mutableStateOf(false) }
    fun update(action: suspend () -> List<PollRow>?) {
        if (voting || creating) return
        voting = true
        scope.launch {
            try {
                action()?.let { rows = it }
            } finally {
                voting = false
            }
        }
    }
    if (creating) {
        NewPollDialog(session, channelId, close = { creating = false }) { made ->
            rows = listOf(made) + rows.orEmpty().filterNot { it.id == made.id }
            creating = false
        }
        return
    }
    LaunchedEffect(channelId, loaded) {
        if (loaded) return@LaunchedEffect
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
                shown == null -> Column {
                    Text(stringResource(R.string.poll_load_failed))
                    TextButton(onClick = { loaded = false }) { Text(stringResource(R.string.retry)) }
                }
                shown.isEmpty() -> Text(stringResource(R.string.polls_none))
                else -> LazyColumn(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    items(shown, key = { it.id }) { poll ->
                        PollCard(poll, voting, vote = { choice ->
                            update { session.vote(channelId, poll.id, choice) }
                        }, takeBack = {
                            update { session.unvote(channelId, poll.id) }
                        })
                    }
                }
            }
        },
        dismissButton = {
            TextButton(enabled = rows != null && !voting, onClick = { if (!voting) creating = true }) {
                Text(stringResource(R.string.poll_new))
            }
        },
        confirmButton = { TextButton(onClick = close) { Text(stringResource(R.string.close)) } },
    )
}

@Composable
private fun PollCard(poll: PollRow, voting: Boolean, vote: (String) -> Unit, takeBack: () -> Unit) {
    val voted = poll.choices.any { it.mine }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(poll.question, style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
        if (poll.several) Text(stringResource(R.string.poll_several), style = MaterialTheme.typography.labelSmall)
        for (choice in poll.choices) {
            val count = stringResource(R.string.poll_votes, choice.votes.toString())
            val mine = if (choice.mine) " · " + stringResource(R.string.poll_mine) else ""
            FilterChip(
                selected = choice.mine,
                enabled = !voting && poll.mayVote,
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
                TextButton(enabled = !voting, onClick = takeBack) { Text(stringResource(R.string.poll_take_back)) }
            } else if (!poll.several) {
                Text(stringResource(R.string.poll_fixed), style = MaterialTheme.typography.labelSmall)
            }
        }
    }
}

@Composable
private fun NewPollDialog(session: Session, channelId: String, close: () -> Unit, created: (PollRow) -> Unit) {
    val scope = rememberCoroutineScope()
    var question by remember { mutableStateOf("") }
    var answers by remember { mutableStateOf("") }
    var several by remember { mutableStateOf(false) }
    var changeable by remember { mutableStateOf(true) }
    var duration by remember { mutableStateOf(0) }
    var expanded by remember { mutableStateOf(false) }
    var sending by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val durations = listOf(0u to R.string.poll_no_end, 60u to R.string.one_hour,
        1440u to R.string.one_day, 10080u to R.string.seven_days)
    val choices = answers.lines().map { it.trim() }.filter { it.isNotEmpty() }
    val longest = choices.maxOfOrNull { it.length } ?: 0
    val length = question.trim().length
    val valid = length in 1..300 && choices.size in 2..10 && longest <= 100
    AlertDialog(
        onDismissRequest = { if (!sending) close() },
        title = { Text(stringResource(R.string.poll_new)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                if (failed) Text(stringResource(R.string.world_err_failed), color = MaterialTheme.colorScheme.error)
                OutlinedTextField(question, { question = it }, enabled = !sending,
                    label = { Text(stringResource(R.string.poll_question)) },
                    isError = length > 300, supportingText = { Text("$length / 300") })
                Text(stringResource(R.string.poll_options_needed))
                OutlinedTextField(answers, { answers = it }, enabled = !sending, minLines = 3,
                    isError = choices.size > 10 || longest > 100,
                    supportingText = { Text(choices.size.toString() + " / 10 · " + longest + " / 100") })
                FilterChip(selected = several, onClick = { several = !several }, enabled = !sending,
                    label = { Text(stringResource(R.string.poll_several)) })
                FilterChip(selected = changeable, onClick = { changeable = !changeable }, enabled = !sending,
                    label = { Text(stringResource(R.string.poll_changeable)) })
                Box {
                    TextButton(enabled = !sending, onClick = { expanded = true }) {
                        Text(stringResource(R.string.poll_duration) + " · " + stringResource(durations[duration].second))
                    }
                    DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                        durations.forEachIndexed { index, item ->
                            DropdownMenuItem(text = { Text(stringResource(item.second)) },
                                onClick = { duration = index; expanded = false })
                        }
                    }
                }
            }
        },
        dismissButton = { TextButton(enabled = !sending, onClick = close) { Text(stringResource(R.string.cancel)) } },
        confirmButton = {
            TextButton(enabled = valid && !sending, onClick = {
                if (!sending) {
                    sending = true
                    failed = false
                    scope.launch {
                        try {
                            val made = session.createPoll(
                                channelId, question, choices.joinToString("\n"), several, changeable, durations[duration].first,
                            )
                            if (made == null) failed = true else created(made)
                        } finally {
                            sending = false
                        }
                    }
                }
            }) { Text(if (sending) stringResource(R.string.loading) else stringResource(R.string.poll_create)) }
        },
    )
}
