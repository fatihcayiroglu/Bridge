package com.bridge.mobile.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Card
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.Answer
import com.bridge.core.EventRow
import com.bridge.mobile.Session
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * A server's events still to come (A7): when and where, how many come, and this account's own answer, given, changed
 * or taken back with one press. Making events stays on the web and the desktop.
 */
@Composable
fun EventsScreen(session: Session, serverId: String, name: String, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val problem by session.problem.collectAsStateWithLifecycle()
    // Null while they are read, and where they could not be.
    var events by remember(serverId) { mutableStateOf<List<EventRow>?>(null) }
    var loaded by remember(serverId) { mutableStateOf(false) }
    LaunchedEffect(serverId) {
        events = session.events(serverId)
        loaded = true
    }
    Scaffold(topBar = { Bar("${stringResource(R.string.events)} · $name", back, session) }) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            problem?.let {
                Text(
                    it.text(),
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite },
                )
            }
            val shown = events
            when {
                !loaded -> Text(stringResource(R.string.loading), modifier = Modifier.padding(16.dp))
                shown != null && shown.isEmpty() -> Text(stringResource(R.string.events_none), modifier = Modifier.padding(16.dp))
                shown != null -> LazyColumn(
                    contentPadding = androidx.compose.foundation.layout.PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(shown, key = { it.id }) { event ->
                        EventCard(event) { answer ->
                            scope.launch {
                                // Pressing the answer that is given takes it back.
                                val next = answer.takeIf { it != event.mine }
                                session.answerEvent(serverId, event.id, next)?.let { events = it }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun EventCard(event: EventRow, answer: (Answer) -> Unit) {
    val format = remember { DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT) }
    val time = format.format(Date(event.starts.toLong())) +
        (event.ends?.let { " – " + DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(it.toLong())) } ?: "")
    Card(Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(event.title, style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
            Text(time, color = MaterialTheme.colorScheme.onSurfaceVariant)
            event.place?.let { Text("${stringResource(R.string.event_place)}: $it", color = MaterialTheme.colorScheme.onSurfaceVariant) }
            event.about?.let { Text(it) }
            Text(stringResource(R.string.event_people, event.coming.toString()), style = MaterialTheme.typography.labelMedium)
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((choice, words) in listOf(
                    Answer.GOING to R.string.event_going,
                    Answer.INTERESTED to R.string.event_maybe,
                    Answer.NOT_GOING to R.string.event_not_going,
                )) {
                    FilterChip(
                        selected = event.mine == choice,
                        onClick = { answer(choice) },
                        label = { Text(stringResource(words)) },
                    )
                }
            }
        }
    }
}
