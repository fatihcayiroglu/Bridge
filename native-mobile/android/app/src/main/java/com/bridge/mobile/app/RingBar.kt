package com.bridge.mobile.app

import android.Manifest
import android.os.Build
import androidx.activity.compose.ManagedActivityResultLauncher
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.RingEnd
import com.bridge.core.RingPhase
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** What a call needs of the system: the microphone, and from Android 13 the notice that it goes on. */
fun callPermissions(): Array<String> = buildList {
    add(Manifest.permission.RECORD_AUDIO)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) add(Manifest.permission.POST_NOTIFICATIONS)
}.toTypedArray()

/** Asks for what a call needs, then does [then]; said no to, the call is only heard. */
@Composable
fun rememberCallAsk(then: () -> Unit): ManagedActivityResultLauncher<Array<String>, Map<String, Boolean>> =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { then() }

/**
 * A call between two people (rust/bridge-mobile/src/ring.rs), above whatever is open: it rings there, is answered or
 * declined there, and is hung up there. In a video call the camera is turned on there, and the other's pictures are
 * shown there.
 */
@Composable
fun RingBar(scope: CoroutineScope, session: Session) {
    val ring by session.ring.collectAsStateWithLifecycle()
    val ended by session.ringEnded.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val answer = rememberCallAsk {
        scope.launch {
            val name = session.ring.value?.name.orEmpty()
            PhoneCodecs.tell(session)
            session.answerRing()
            if (session.ring.value != null) CallService.start(context, name)
        }
    }
    LaunchedEffect(ended) {
        if (ended != null) {
            delay(4_000)
            session.forgetRingEnded()
        }
    }
    val now = ring
    if (now == null) {
        ended?.let { end ->
            Surface(color = MaterialTheme.colorScheme.surfaceVariant, modifier = Modifier.fillMaxWidth()) {
                Text(end.text(), modifier = Modifier.padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite })
            }
        }
        return
    }
    Surface(color = MaterialTheme.colorScheme.primaryContainer, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val line = when (now.phase) {
                RingPhase.RINGING -> stringResource(R.string.ring_incoming, now.name)
                RingPhase.CALLING -> stringResource(R.string.ring_calling, now.name)
                RingPhase.CONNECTING -> stringResource(R.string.call_connecting)
                RingPhase.TALKING -> stringResource(R.string.ring_active, now.name)
            }
            Text(line, style = MaterialTheme.typography.titleSmall, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (now.phase == RingPhase.RINGING) {
                    Button(onClick = { answer.launch(callPermissions()) }) { Text(stringResource(R.string.ring_accept)) }
                    OutlinedButton(onClick = { scope.launch { session.hangUp() } }) { Text(stringResource(R.string.ring_decline)) }
                } else {
                    if (now.phase == RingPhase.TALKING || now.phase == RingPhase.CONNECTING) {
                        OutlinedButton(onClick = { session.setRingMuted(!now.muted) }) {
                            Text(stringResource(if (now.muted) R.string.call_unmute else R.string.call_mute))
                        }
                    }
                    Button(
                        onClick = { scope.launch { session.hangUp() } },
                        colors = ButtonDefaults.buttonColors(containerColor = MaterialTheme.colorScheme.error),
                    ) { Text(stringResource(R.string.ring_end)) }
                }
            }
            if (now.video && (now.phase == RingPhase.TALKING || now.phase == RingPhase.CONNECTING)) {
                CameraAndPictures(scope, session, now.camera, now.videos, mapOf(now.userId to now.name))
            }
        }
    }
}

@Composable
private fun RingEnd.text(): String = stringResource(
    when (this) {
        RingEnd.DECLINED -> R.string.ring_declined
        RingEnd.NO_ANSWER -> R.string.ring_no_answer
        RingEnd.MISSED -> R.string.ring_missed
        RingEnd.ENDED -> R.string.ring_ended
        RingEnd.ELSEWHERE -> R.string.ring_elsewhere
        RingEnd.LOST -> R.string.call_lost
        RingEnd.FAILED -> R.string.call_failed
    },
)
