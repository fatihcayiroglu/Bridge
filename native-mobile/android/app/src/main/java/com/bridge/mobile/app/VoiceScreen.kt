package com.bridge.mobile.app

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.CallEnd
import com.bridge.core.CallPerson
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** A voice channel: its call, and the way into its world. The call goes on when this screen is left. */
@Composable
fun VoiceScreen(scope: CoroutineScope, session: Session, route: Route.Voice, open: (Route) -> Unit, back: () -> Unit) {
    val call by session.call.collectAsStateWithLifecycle()
    val ended by session.callEnded.collectAsStateWithLifecycle()
    val problem by session.problem.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val here = call?.takeIf { it.channelId == route.channelId }
    // The microphone (and, from Android 13, the notice of the call) are asked for at the first call; without the
    // microphone the call is only heard.
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        scope.launch {
            session.joinCall(route.serverId, route.channelId)
            if (session.call.value != null) CallService.start(context, route.name)
        }
    }
    LaunchedEffect(here != null) {
        while (here != null) {
            session.refreshCall()
            delay(300)
        }
    }
    Scaffold(topBar = { Bar("🔊 " + route.name, back, session) }) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            problem?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
            ended?.let { end ->
                Text(end.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
            when {
                here == null -> Button(onClick = {
                    val wanted = buildList {
                        add(Manifest.permission.RECORD_AUDIO)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
                    }
                    ask.launch(wanted.toTypedArray())
                }) { Text(stringResource(R.string.join)) }
                here.joining -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(Modifier.size(24.dp))
                    Text(stringResource(R.string.call_connecting))
                }
                else -> {
                    Text(stringResource(R.string.call_on), style = MaterialTheme.typography.titleMedium)
                    if (here.people.isEmpty()) Text(stringResource(R.string.call_alone), color = MaterialTheme.colorScheme.onSurfaceVariant)
                    here.people.forEach { Person(it) }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { scope.launch { if (here.muted) session.setCallQuiet(false, false) else session.setCallQuiet(true, here.deafened) } }) {
                            Text(stringResource(if (here.muted) R.string.call_unmute else R.string.call_mute))
                        }
                        OutlinedButton(onClick = { scope.launch { if (here.deafened) session.setCallQuiet(false, false) else session.setCallQuiet(true, true) } }) {
                            Text(stringResource(if (here.deafened) R.string.call_undeafen else R.string.call_deafen))
                        }
                    }
                    Soundboard(scope, session, route.serverId)
                    Button(onClick = { scope.launch { session.leaveCall() } }, modifier = Modifier.fillMaxWidth()) {
                        Text(stringResource(R.string.call_leave))
                    }
                }
            }
            OutlinedButton(onClick = { open(Route.World(route.serverId, route.channelId, route.name)) }) {
                Text(stringResource(R.string.world_title))
            }
        }
    }
}

@Composable
private fun Person(person: CallPerson) {
    val marks = buildList {
        if (person.talking) add(stringResource(R.string.call_speaking))
        if (person.muted) add(stringResource(R.string.call_mic_off))
    }
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(if (person.talking) "●" else "○", color = if (person.talking) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline)
        Text(person.name, style = MaterialTheme.typography.bodyLarge)
        if (marks.isNotEmpty()) Text(marks.joinToString(" · "), color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
internal fun CallEnd.text(): String = stringResource(
    when (this) {
        CallEnd.LOST -> R.string.call_lost
        CallEnd.FULL, CallEnd.FORBIDDEN -> R.string.call_not_joined
        CallEnd.FAILED -> R.string.call_failed
    },
)
