package com.bridge.mobile.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.bridge.core.Place
import com.bridge.core.ServerRow
import com.bridge.mobile.Screen
import com.bridge.mobile.Session

/** Where the person is, below the list of servers and conversations. */
sealed interface Route {
    data class Server(val server: ServerRow) : Route
    data class Talk(val place: Place, val title: String) : Route
    /** The 3D world of a voice channel and its games. */
    data class World(val serverId: String, val channelId: String, val name: String) : Route
    data object Settings : Route
    data object LetIn : Route
    /** Where the account is signed in, and which sessions are the person's devices. */
    data object Devices : Route
}

class MainActivity : ComponentActivity() {
    override fun onDestroy() {
        // A sound is for the activity that is on screen.
        (application as BridgeApplication).session.onSound = null
        super.onDestroy()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val app = application as BridgeApplication
        val cues = Cues(this)
        app.session.onSound = { cue, from -> cues.play(cue, from, window?.decorView) }
        setContent {
            val look by app.look.collectAsStateWithLifecycle()
            BridgeTheme(look) {
                Surface(Modifier.fillMaxSize()) {
                    BridgeApp(app, app.session)
                }
            }
        }
    }
}

@Composable
fun BridgeApp(app: BridgeApplication, session: Session) {
    val screen by session.screen.collectAsStateWithLifecycle()
    when (val s = screen) {
        Screen.Starting -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        is Screen.SignIn -> SignInScreen(app.scope, session, s)
        is Screen.Code -> CodeScreen(app.scope, session, s)
        is Screen.Pair -> {
            BackHandler { session.stopPairing() }
            PairScreen(session, s)
        }
        is Screen.In -> {
            val locked by app.lock.locked.collectAsStateWithLifecycle()
            if (locked) {
                Locked(app)
                return
            }
            val stack = remember(s.me.id) { mutableStateListOf<Route>() }
            // Back closes what is on top; at the list itself the system leaves the app (S4).
            BackHandler(enabled = stack.isNotEmpty()) { stack.removeAt(stack.lastIndex) }
            when (val top = stack.lastOrNull()) {
                null -> HomeScreen(app, session, s.me, open = { stack.add(it) })
                is Route.Server -> ServerScreen(session, top.server, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                is Route.Talk -> TalkScreen(app.scope, session, top.place, top.title, back = { stack.removeAt(stack.lastIndex) })
                is Route.World -> WorldScreen(app.scope, session, top, back = { stack.removeAt(stack.lastIndex) })
                Route.Settings -> SettingsScreen(app, session, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                Route.LetIn -> LetInScreen(app.scope, session, back = { stack.removeAt(stack.lastIndex) })
                Route.Devices -> DevicesScreen(app.scope, session, back = { stack.removeAt(stack.lastIndex) })
            }
        }
    }
}

/** What is shown while the lock is on: nothing of the conversations, and the way to be seen again. */
@Composable
private fun Locked(app: BridgeApplication) {
    val activity = LocalContext.current as android.app.Activity
    val title = stringResource(R.string.app_unlock)
    LaunchedEffect(Unit) { app.lock.unlock(activity, title) }
    Column(
        Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(stringResource(R.string.app_locked), style = MaterialTheme.typography.titleLarge)
        Button(onClick = { app.lock.unlock(activity, title) }) { Text(stringResource(R.string.app_unlock)) }
    }
}
