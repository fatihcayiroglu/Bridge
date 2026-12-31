package com.bridge.mobile.app

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.SoundRow
import com.bridge.core.StageAct
import com.bridge.core.StagePersonView
import com.bridge.core.StageRefusal
import com.bridge.core.StageSaid
import com.bridge.core.StageView
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** The longest topic the server keeps (`STAGE_TOPIC_MAX` of the core). */
private const val TOPIC_MAX = 200

/**
 * A stage channel (rust/bridge-mobile/src/stage.rs): a few speak, the others listen and may raise a hand; who manages
 * it chooses who speaks, its topic and whether it is live. The sound is the call's, and goes on when this screen is left.
 */
@Composable
fun StageScreen(scope: CoroutineScope, session: Session, route: Route.Stage, back: () -> Unit) {
    val call by session.call.collectAsStateWithLifecycle()
    val stage by session.stage.collectAsStateWithLifecycle()
    val said by session.stageSaid.collectAsStateWithLifecycle()
    val ended by session.callEnded.collectAsStateWithLifecycle()
    val problem by session.problem.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val here = stage?.takeIf { it.channelId == route.channelId }
    val sound = call?.takeIf { it.channelId == route.channelId }
    var writing by rememberSaveable { mutableStateOf(false) }
    // A listener opens no microphone; it is asked for when the call is joined, for the time this person speaks.
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        scope.launch {
            session.enterStage(route.serverId, route.channelId)
            if (session.call.value != null) CallService.start(context, route.name)
        }
    }
    LaunchedEffect(here != null) {
        while (here != null) {
            session.refreshCall()
            delay(400)
        }
    }
    Scaffold(topBar = { Bar("🎙 " + route.name, back, session) }) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            problem?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
            ended?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
            said?.let { now ->
                Text(
                    stringResource(if (now == StageSaid.YOU_SPEAK) R.string.stage_you_speak else R.string.stage_you_listen),
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Assertive },
                )
                LaunchedEffect(now) {
                    delay(8_000)
                    session.forgetStageSaid()
                }
            }
            when {
                here == null -> Button(onClick = {
                    session.forgetStageSaid()
                    val wanted = buildList {
                        add(Manifest.permission.RECORD_AUDIO)
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
                    }
                    ask.launch(wanted.toTypedArray())
                }) { Text(stringResource(R.string.join)) }
                !here.entered && here.busy -> Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    CircularProgressIndicator(Modifier.size(24.dp))
                    Text(stringResource(R.string.loading))
                }
                !here.entered -> {
                    here.refused?.let { Text(it.text(), color = MaterialTheme.colorScheme.error) }
                    Button(onClick = { scope.launch { session.enterStage(route.serverId, route.channelId) } }) {
                        Text(stringResource(R.string.join))
                    }
                }
                else -> Entered(scope, session, here, sound?.muted == true, onTopic = { writing = true })
            }
        }
    }
    if (writing && here != null) TopicDialog(here.topic, done = { topic ->
        writing = false
        if (topic != null) scope.launch { session.stageAct(StageAct.Topic(topic)) }
    })
}

@Composable
private fun Entered(scope: CoroutineScope, session: Session, stage: StageView, muted: Boolean, onTopic: () -> Unit) {
    if (stage.live) Text("● " + stringResource(R.string.stage_live), color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.labelLarge)
    if (stage.topic.isNotBlank()) Text(stage.topic, style = MaterialTheme.typography.titleMedium)
    stage.refused?.let { Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
    val act = { what: StageAct -> scope.launch { session.stageAct(what) }; Unit }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (stage.iSpeak) {
            OutlinedButton(onClick = { scope.launch { session.setCallQuiet(!muted, false) } }, enabled = !stage.busy) {
                Text(stringResource(if (muted) R.string.call_unmute else R.string.call_mute))
            }
            OutlinedButton(onClick = { act(StageAct.Speak(false)) }, enabled = !stage.busy) { Text(stringResource(R.string.stage_listen)) }
        } else {
            OutlinedButton(onClick = { act(StageAct.Hand(!stage.myHand)) }, enabled = !stage.busy) {
                Text(stringResource(if (stage.myHand) R.string.stage_hand_down else R.string.stage_hand_up))
            }
            if (stage.manages) OutlinedButton(onClick = { act(StageAct.Speak(true)) }, enabled = !stage.busy) { Text(stringResource(R.string.stage_speak)) }
        }
        if (stage.manages) {
            OutlinedButton(onClick = { act(StageAct.Live(!stage.live)) }, enabled = !stage.busy) {
                Text(stringResource(if (stage.live) R.string.stage_live_end else R.string.stage_live_start))
            }
            OutlinedButton(onClick = onTopic, enabled = !stage.busy) { Text(stringResource(R.string.stage_topic_change)) }
        }
    }
    People(R.string.stage_speakers, stage.speakers, stage, speakers = true, act = act)
    People(R.string.stage_listeners, stage.listeners, stage, speakers = false, act = act)
    Soundboard(scope, session, stage.serverId)
    Button(onClick = { scope.launch { session.leaveStage() } }, modifier = Modifier.fillMaxWidth()) { Text(stringResource(R.string.stage_leave)) }
}

@Composable
private fun People(title: Int, people: List<StagePersonView>, stage: StageView, speakers: Boolean, act: (StageAct) -> Unit) {
    Text(
        stringResource(title) + " (" + people.size + ")",
        style = MaterialTheme.typography.titleSmall,
        modifier = Modifier.semantics { heading() },
    )
    people.forEach { person ->
        val marks = buildList {
            if (person.speaking) add(stringResource(R.string.call_speaking))
            if (speakers && person.muted) add(stringResource(R.string.call_mic_off))
            if (person.handRaised) add("✋")
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(if (person.speaking) "●" else "○", color = if (person.speaking) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline)
            Column(Modifier.weight(1f)) {
                Text(person.name, style = MaterialTheme.typography.bodyLarge)
                if (marks.isNotEmpty()) Text(marks.joinToString(" · "), color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (stage.manages) {
                TextButton(onClick = { act(if (speakers) StageAct.Demote(person.userId) else StageAct.Promote(person.userId)) }, enabled = !stage.busy) {
                    Text(stringResource(if (speakers) R.string.stage_demote else R.string.stage_promote))
                }
            }
        }
    }
}

@Composable
private fun TopicDialog(was: String, done: (String?) -> Unit) {
    var topic by rememberSaveable { mutableStateOf(was) }
    AlertDialog(
        onDismissRequest = { done(null) },
        title = { Text(stringResource(R.string.stage_topic_change)) },
        text = { OutlinedTextField(topic, { topic = it.take(TOPIC_MAX) }, singleLine = true) },
        confirmButton = { Button(onClick = { done(topic.trim()) }) { Text(stringResource(R.string.save)) } },
        dismissButton = { TextButton(onClick = { done(null) }) { Text(stringResource(R.string.cancel)) } },
    )
}

/**
 * The soundboard of the server, in the call of a voice channel or a stage (rust/bridge-mobile/src/soundboard.rs): its
 * sounds and every server's own, played for everybody in the call, who played what, and whose sounds are heard here.
 */
@Composable
fun Soundboard(scope: CoroutineScope, session: Session, serverId: String) {
    val heard by session.soundHeard.collectAsStateWithLifecycle()
    var open by rememberSaveable { mutableStateOf(false) }
    var search by rememberSaveable { mutableStateOf("") }
    var sounds by remember { mutableStateOf<List<SoundRow>?>(null) }
    var players by remember { mutableStateOf(session.soundPlayers()) }
    heard?.let { sound ->
        Text(
            stringResource(R.string.sound_played_by, sound.who, sound.name),
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        )
        LaunchedEffect(sound) {
            players = session.soundPlayers()
            delay(4_000)
            session.forgetSoundHeard()
        }
    }
    OutlinedButton(onClick = { open = !open }) { Text("🔊 " + stringResource(R.string.soundboard)) }
    if (!open) return
    LaunchedEffect(search) {
        delay(300)
        sounds = session.sounds(serverId, search)
    }
    OutlinedTextField(search, { search = it.take(64) }, label = { Text(stringResource(R.string.sound_search)) }, singleLine = true, modifier = Modifier.fillMaxWidth())
    when (val shown = sounds) {
        null -> CircularProgressIndicator(Modifier.size(24.dp))
        else -> if (shown.isEmpty()) {
            Text(stringResource(if (search.isBlank()) R.string.sounds_none else R.string.sounds_not_found), color = MaterialTheme.colorScheme.onSurfaceVariant)
        } else {
            val play = stringResource(R.string.sound_play)
            val locked = stringResource(R.string.sound_locked)
            shown.chunked(2).forEach { pair ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    pair.forEach { sound ->
                        OutlinedButton(
                            onClick = { scope.launch { session.playSound(sound.id) } },
                            enabled = !sound.locked,
                            modifier = Modifier.weight(1f).semantics {
                                contentDescription = play + ": " + sound.name
                                if (sound.locked) stateDescription = locked
                            },
                        ) { Text((if (sound.locked) "🔒 " else "") + sound.emoji + " " + sound.name) }
                    }
                    if (pair.size == 1) Spacer(Modifier.weight(1f))
                }
            }
        }
    }
    if (players.isNotEmpty()) {
        Text(stringResource(R.string.sound_players), style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { heading() })
        players.forEach { player ->
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(player.name, Modifier.weight(1f))
                TextButton(onClick = {
                    session.hushSoundsOf(player.userId, !player.hushed)
                    players = session.soundPlayers()
                }) { Text(stringResource(if (player.hushed) R.string.call_unmute else R.string.call_mute)) }
            }
        }
    }
}

@Composable
private fun StageRefusal.text(): String = stringResource(
    when (this) {
        StageRefusal.UNAVAILABLE -> R.string.stage_unavailable
        StageRefusal.ROLE_REFUSED -> R.string.stage_role_refused
        StageRefusal.REFUSED -> R.string.stage_refused
    },
)
