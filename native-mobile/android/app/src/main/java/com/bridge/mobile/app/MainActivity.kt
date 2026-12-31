package com.bridge.mobile.app

import android.content.Intent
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
import com.bridge.core.Opened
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
    /** A voice channel: its call, and the way into its world. */
    data class Voice(val serverId: String, val channelId: String, val name: String) : Route
    /** A stage channel: who speaks, who listens, and its sound. */
    data class Stage(val serverId: String, val channelId: String, val name: String) : Route
    data object Settings : Route
    data object LetIn : Route
    /** Where the account is signed in, and which sessions are the person's devices. */
    data object Devices : Route
    /** The account's password, two-factor sign-in, e-mail address and passkeys. */
    data object Security : Route
    /** A server's events still to come, and this account's answers. */
    data class Events(val serverId: String, val name: String) : Route
    /** Mentions, replies and direct messages that wait for this account. */
    data object Inbox : Route
    /** The bots of the catalog for a community, with what each asks to be allowed. */
    data class Bots(val serverId: String, val name: String) : Route
    /** The packages of the marketplace: themes, games and community templates. */
    data object Packages : Route
    /** The posts of a forum channel. */
    data class Forum(val channelId: String, val name: String) : Route
    /** A thread: the answers to a message ([messageId]) or a forum post ([threadId]). */
    data class Thread(val threadId: String?, val messageId: String?, val name: String) : Route
}

class MainActivity : ComponentActivity() {
    override fun onDestroy() {
        // A sound is for the activity that is on screen.
        (application as BridgeApplication).session.onSound = null
        super.onDestroy()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val session = (application as BridgeApplication).session
        intent.data?.let { session.openLink(it.toString()) }
        LocalNotices.ids(intent)?.let { session.openNotice(it) }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val app = application as BridgeApplication
        val cues = Cues(this)
        app.session.onSound = { cue, from -> cues.play(cue, from, window?.decorView) }
        if (savedInstanceState == null) {
            intent?.data?.let { app.session.openLink(it.toString()) }
            LocalNotices.ids(intent)?.let { app.session.openNotice(it) }
        }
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
            val opened by session.opened.collectAsStateWithLifecycle()
            // A link shows a place; joining a server by one is still asked on the list of servers.
            LaunchedEffect(opened) {
                when (val link = opened) {
                    null -> return@LaunchedEffect
                    // The list of servers asks, and says it is followed.
                    is Opened.Invite -> {
                        stack.clear()
                        return@LaunchedEffect
                    }
                    is Opened.Server -> {
                        session.loadHome()
                        session.servers.value.find { it.id == link.serverId }?.let { stack.add(Route.Server(it)) }
                    }
                    is Opened.Channel, is Opened.Direct, is Opened.Group -> session.placeOfLink(link)?.let { stack.add(Route.Talk(it.place, it.title)) }
                }
                session.followed()
            }
            // The app opens again where it was: the conversation open last, under its server (as the Capacitor app
            // kept the selection). A link or a tapped notice goes first.
            LaunchedEffect(s.me.id) {
                if (session.opened.value != null || stack.isNotEmpty()) return@LaunchedEffect
                val link = session.lastPlace() ?: return@LaunchedEffect
                val found = session.placeOfLink(link) ?: return@LaunchedEffect
                if (session.opened.value != null || stack.isNotEmpty()) return@LaunchedEffect
                val serverId = (found.place as? Place.Channel)?.serverId
                if (serverId != null) {
                    session.loadHome()
                    session.servers.value.find { it.id == serverId }?.let { stack.add(Route.Server(it)) }
                }
                stack.add(Route.Talk(found.place, found.title))
            }
            // Back closes what is on top; at the list itself the system leaves the app (S4).
            BackHandler(enabled = stack.isNotEmpty()) { stack.removeAt(stack.lastIndex) }
            // A call between two people shows above every screen: it can ring whatever is open.
            Column(Modifier.fillMaxSize()) {
                RingBar(app.scope, session)
                Box(Modifier.weight(1f)) {
                    when (val top = stack.lastOrNull()) {
                        null -> HomeScreen(app, session, s.me, open = { stack.add(it) })
                        is Route.Server -> ServerScreen(session, top.server, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                        is Route.Talk -> TalkScreen(app.scope, session, top.place, top.title, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                        is Route.World -> WorldScreen(app.scope, session, top, back = { stack.removeAt(stack.lastIndex) })
                        is Route.Voice -> VoiceScreen(app.scope, session, top, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                        is Route.Stage -> StageScreen(app.scope, session, top, back = { stack.removeAt(stack.lastIndex) })
                        Route.Settings -> SettingsScreen(app, session, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                        Route.LetIn -> LetInScreen(app.scope, session, back = { stack.removeAt(stack.lastIndex) })
                        Route.Devices -> DevicesScreen(app.scope, session, back = { stack.removeAt(stack.lastIndex) })
                        Route.Security -> SecurityScreen(session, back = { stack.removeAt(stack.lastIndex) })
                        is Route.Events -> EventsScreen(session, top.serverId, top.name, back = { stack.removeAt(stack.lastIndex) })
                        Route.Inbox -> InboxScreen(session, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                        is Route.Bots -> BotsScreen(session, top.serverId, top.name, back = { stack.removeAt(stack.lastIndex) })
                        Route.Packages -> PackagesScreen(session, back = { stack.removeAt(stack.lastIndex) })
                        is Route.Forum -> ForumScreen(session, top.channelId, top.name, open = { stack.add(it) }, back = { stack.removeAt(stack.lastIndex) })
                        is Route.Thread -> ThreadScreen(session, top, back = { stack.removeAt(stack.lastIndex) })
                    }
                }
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
