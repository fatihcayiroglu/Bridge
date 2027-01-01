package com.bridge.mobile.app

import android.Manifest
import android.app.Activity
import android.media.projection.MediaProjectionManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.CallEnd
import com.bridge.core.CallPerson
import com.bridge.core.CallVideo
import com.bridge.core.CallView
import com.bridge.core.ScreenShare
import android.graphics.SurfaceTexture
import android.view.TextureView
import kotlinx.coroutines.Dispatchers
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
    // What this phone's system reads goes with the join, so it is told first.
    LaunchedEffect(Unit) { PhoneCodecs.tell(session) }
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
                    if (!here.listening) {
                        Videos(scope, session, here)
                        ScreenSharing(session)
                    }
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

/** The camera of this phone and the others' pictures; the camera goes off when this screen is left. */
@Composable
private fun Videos(scope: CoroutineScope, session: Session, call: CallView) {
    CameraAndPictures(scope, session, call.camera, call.videos, call.people.associate { it.userId to it.name })
}

/**
 * The camera of this phone and the others' pictures in a call, a channel's or one between two people (`names`: who
 * is who). The camera goes off when this is left.
 */
@Composable
internal fun CameraAndPictures(
    scope: CoroutineScope,
    session: Session,
    camera: Boolean,
    videos: List<CallVideo>,
    names: Map<String, String>,
) {
    val context = LocalContext.current
    val writer = remember { CameraWriter(context.applicationContext, session) }
    val reader = remember { PictureReader(session) }
    var trouble by remember { mutableStateOf<CameraTrouble?>(null) }
    DisposableEffect(Unit) {
        onDispose {
            writer.close()
            reader.close()
        }
    }
    val askCamera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) writer.start { trouble = it } else trouble = CameraTrouble.NOT_ALLOWED
    }
    trouble?.let { Text(it.text(), color = MaterialTheme.colorScheme.error, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
    OutlinedButton(onClick = {
        trouble = null
        when {
            camera -> scope.launch(Dispatchers.IO) { writer.stop() }
            writer.allowed() -> writer.start { trouble = it }
            else -> askCamera.launch(Manifest.permission.CAMERA)
        }
    }) { Text(stringResource(if (camera) R.string.call_camera_off else R.string.call_camera_on)) }
    if (camera) PictureTile(stringResource(R.string.call_kind_camera)) { writer.showOn(it) }
    videos.forEach { video ->
        key(video.producerId) {
            val label = (names[video.userId] ?: "") + " · " +
                stringResource(if (video.screen) R.string.call_kind_screen else R.string.call_kind_camera)
            if (video.unreadable) {
                Text(label, style = MaterialTheme.typography.labelLarge)
                Text(stringResource(R.string.call_video_unreadable), color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                PictureTile(label) { reader.showOn(video.producerId, it) }
            }
        }
    }
}

/** A picture on the screen, under its label; `show` is told its surface, and `null` once it is gone. */
@Composable
private fun PictureTile(label: String, show: (SurfaceTexture?) -> Unit) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    AndroidView(
        factory = { context ->
            TextureView(context).apply {
                contentDescription = label
                surfaceTextureListener = object : TextureView.SurfaceTextureListener {
                    override fun onSurfaceTextureAvailable(texture: SurfaceTexture, width: Int, height: Int) = show(texture)
                    override fun onSurfaceTextureSizeChanged(texture: SurfaceTexture, width: Int, height: Int) = Unit
                    override fun onSurfaceTextureDestroyed(texture: SurfaceTexture): Boolean {
                        show(null)
                        return true
                    }
                    override fun onSurfaceTextureUpdated(texture: SurfaceTexture) = Unit
                }
            }
        },
        modifier = Modifier.fillMaxWidth().aspectRatio(4f / 3f),
    )
}

@Composable
private fun CameraTrouble.text(): String = stringResource(
    when (this) {
        CameraTrouble.NOT_ALLOWED -> R.string.call_camera_not_allowed
        CameraTrouble.NONE -> R.string.call_no_camera
        CameraTrouble.FAILED -> R.string.call_camera_failed
    },
)

/** The consent result is never reused, and the prepared source cannot cross calls while the system dialog is open. */
@Composable
private fun ScreenSharing(session: Session) {
    val context = LocalContext.current
    val status by ScreenShareService.status.collectAsStateWithLifecycle()
    var pending by remember { mutableStateOf<ScreenShare?>(null) }
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val source = pending
        pending = null
        val consent = result.data
        if (result.resultCode == Activity.RESULT_OK && consent != null && source != null) {
            ScreenShareService.start(context.applicationContext, consent, source)
        } else source?.revoke()
    }
    when (status) {
        ScreenShareService.Status.SHARING -> {
            Text(stringResource(R.string.call_screen_sharing), modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            OutlinedButton(onClick = { ScreenShareService.stop(context) }) { Text(stringResource(R.string.call_screen_off)) }
        }
        ScreenShareService.Status.STARTING, ScreenShareService.Status.STOPPING ->
            CircularProgressIndicator(Modifier.size(24.dp))
        else -> {
            if (status == ScreenShareService.Status.FAILED) {
                Text(stringResource(R.string.call_screen_failed), color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            }
            OutlinedButton(enabled = pending == null, onClick = {
                val source = session.prepareScreen() ?: return@OutlinedButton
                pending = source
                val manager = context.getSystemService(MediaProjectionManager::class.java)
                try {
                    ask.launch(manager.createScreenCaptureIntent())
                } catch (_: Exception) {
                    pending = null
                    source.revoke()
                }
            }) { Text(stringResource(R.string.call_screen_on)) }
        }
    }
}
