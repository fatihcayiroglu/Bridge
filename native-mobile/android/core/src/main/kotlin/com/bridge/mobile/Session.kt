package com.bridge.mobile

import com.bridge.core.Bridge
import com.bridge.core.Changed
import com.bridge.core.ChannelSection
import com.bridge.core.DirectRow
import com.bridge.core.Entered
import com.bridge.core.Link
import com.bridge.core.Person
import com.bridge.core.Place
import com.bridge.core.ServerRow
import com.bridge.core.TalkView
import com.bridge.core.Vault
import com.bridge.core.Watcher
import com.bridge.core.serverAddress
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** Where the address of the last server is kept. It is not a secret; the sign-in is, and goes to the [Vault]. */
interface KeptAddress {
    fun read(): String?
    fun write(address: String?)
}

sealed interface Screen {
    data object Starting : Screen
    data class SignIn(val address: String, val problem: Shown? = null, val busy: Boolean = false) : Screen
    data class Code(val problem: Shown? = null, val busy: Boolean = false) : Screen
    data class In(val me: Person) : Screen
}

/** A stable name of a conversation, for maps and lists. */
val Place.key: String
    get() = when (this) {
        is Place.Channel -> "c:$channelId"
        is Place.Direct -> "d:$dmId"
        is Place.Group -> "g:$groupId"
    }

/**
 * One person on one server, for the screens: what the shared core knows, as flows. The rules are the core's
 * (rust/bridge-mobile); this only asks it and tells the screens when to look again. It holds no secret.
 */
class Session(
    private val scope: CoroutineScope,
    private val vault: Vault,
    private val kept: KeptAddress,
) {
    private var bridge: Bridge? = null
    private val changes = Channel<Changed>(Channel.UNLIMITED)

    private val _screen = MutableStateFlow<Screen>(Screen.Starting)
    val screen: StateFlow<Screen> = _screen.asStateFlow()
    private val _link = MutableStateFlow(Link.RESTING)
    val link: StateFlow<Link> = _link.asStateFlow()
    private val _servers = MutableStateFlow<List<ServerRow>>(emptyList())
    val servers: StateFlow<List<ServerRow>> = _servers.asStateFlow()
    private val _channels = MutableStateFlow<Map<String, List<ChannelSection>>>(emptyMap())
    val channels: StateFlow<Map<String, List<ChannelSection>>> = _channels.asStateFlow()
    private val _directs = MutableStateFlow<List<DirectRow>>(emptyList())
    val directs: StateFlow<List<DirectRow>> = _directs.asStateFlow()
    private val _talks = MutableStateFlow<Map<String, TalkView>>(emptyMap())
    val talks: StateFlow<Map<String, TalkView>> = _talks.asStateFlow()
    /** What the last action of a conversation could not do; cleared by the next one. */
    private val _problem = MutableStateFlow<Shown?>(null)
    val problem: StateFlow<Shown?> = _problem.asStateFlow()

    private val watcher = object : Watcher {
        // On a thread of the core: only take note.
        override fun changed(what: Changed) {
            changes.trySend(what)
        }
    }

    init {
        scope.launch { for (what in changes) look(what) }
    }

    private fun look(what: Changed) {
        val bridge = bridge ?: return
        when (what) {
            is Changed.Link -> _link.value = what.link
            is Changed.Servers -> _servers.value = bridge.servers()
            is Changed.Channels -> _channels.update { it + (what.serverId to bridge.channels(what.serverId)) }
            is Changed.Directs -> _directs.value = bridge.directs()
            is Changed.Talk -> _talks.update { it + (what.place.key to bridge.talk(what.place)) }
            is Changed.SignedOut -> signedOut(Shown(Problem.SignedOut))
        }
    }

    private fun signedOut(problem: Shown?) {
        _servers.value = emptyList()
        _channels.value = emptyMap()
        _directs.value = emptyList()
        _talks.value = emptyMap()
        _link.value = Link.RESTING
        _screen.value = Screen.SignIn(bridge?.address() ?: kept.read().orEmpty(), problem)
    }

    private fun open(address: String): Bridge {
        val now = bridge
        if (now != null && now.address() == address) return now
        now?.close()
        return Bridge(address, vault, watcher).also { bridge = it }
    }

    /** At the start of the app: the last server, and whoever was signed in there. */
    suspend fun start() {
        val address = kept.read()
        if (address == null) {
            _screen.value = Screen.SignIn("")
            return
        }
        try {
            val me = open(address).resume()
            if (me == null) _screen.value = Screen.SignIn(address) else entered(me)
        } catch (e: Throwable) {
            // Without a connection the kept sign-in waits; the person may try again.
            _screen.value = Screen.SignIn(address, e.shown())
        }
    }

    suspend fun signIn(typed: String, name: String, password: String) {
        if (name.isBlank() || password.isEmpty()) {
            _screen.value = Screen.SignIn(typed, Shown(Problem.Missing))
            return
        }
        val address = try {
            serverAddress(typed)
        } catch (e: Throwable) {
            _screen.value = Screen.SignIn(typed, addressProblem(typed, e))
            return
        }
        _screen.value = Screen.SignIn(typed, busy = true)
        try {
            when (val entered = open(address).signIn(name, password)) {
                is Entered.In -> {
                    kept.write(address)
                    entered(entered.me)
                }
                is Entered.CodeWanted -> {
                    kept.write(address)
                    _screen.value = Screen.Code()
                }
            }
        } catch (e: Throwable) {
            _screen.value = Screen.SignIn(typed, e.shown())
        }
    }

    suspend fun secondStep(code: String) {
        val bridge = bridge ?: return
        _screen.value = Screen.Code(busy = true)
        try {
            entered(bridge.secondStep(code.trim()))
        } catch (e: Throwable) {
            val shown = e.shown()
            _screen.value = if (shown.problem == Problem.CodeExpired) {
                Screen.SignIn(bridge.address(), shown)
            } else {
                Screen.Code(shown)
            }
        }
    }

    fun backToSignIn() {
        _screen.value = Screen.SignIn(bridge?.address() ?: kept.read().orEmpty())
    }

    private suspend fun entered(me: Person) {
        _screen.value = Screen.In(me)
        _link.value = bridge?.link() ?: Link.RESTING
        loadHome()
    }

    suspend fun loadHome() {
        val bridge = bridge ?: return
        attempt { bridge.loadServers() }
        attempt { bridge.loadDirects() }
        _servers.value = bridge.servers()
        _directs.value = bridge.directs()
    }

    suspend fun loadChannels(serverId: String) {
        val bridge = bridge ?: return
        attempt { bridge.loadChannels(serverId) }
        _channels.update { it + (serverId to bridge.channels(serverId)) }
    }

    suspend fun openTalk(place: Place) {
        val bridge = bridge ?: return
        attempt { bridge.open(place) }
        _talks.update { it + (place.key to bridge.talk(place)) }
    }

    suspend fun leaveTalk() {
        bridge?.leave()
    }

    suspend fun loadOlder(place: Place) {
        val bridge = bridge ?: return
        attempt { bridge.loadOlder(place) }
        _talks.update { it + (place.key to bridge.talk(place)) }
    }

    suspend fun send(place: Place, words: String, answers: String?) =
        talkAction(place) { it.send(place, words, answers) }

    suspend fun sendAgain(place: Place, id: String) = talkAction(place) { it.sendAgain(place, id) }

    fun discard(place: Place, id: String) {
        val bridge = bridge ?: return
        bridge.discard(place, id)
        _talks.update { it + (place.key to bridge.talk(place)) }
    }

    suspend fun edit(place: Place, id: String, words: String) = talkAction(place) { it.edit(place, id, words) }

    suspend fun delete(place: Place, id: String) = talkAction(place) { it.delete(place, id) }

    suspend fun react(place: Place, id: String, emoji: String) = talkAction(place) { it.react(place, id, emoji) }

    private suspend fun talkAction(place: Place, action: suspend (Bridge) -> Unit): Boolean {
        val bridge = bridge ?: return false
        val ok = attempt { action(bridge) }
        _talks.update { it + (place.key to bridge.talk(place)) }
        return ok
    }

    private suspend fun attempt(action: suspend () -> Unit): Boolean = try {
        action()
        _problem.value = null
        true
    } catch (e: Throwable) {
        val shown = e.shown()
        if (shown.problem == Problem.SignedOut) signedOut(shown) else _problem.value = shown
        false
    }

    fun clearProblem() {
        _problem.value = null
    }

    /** In front of a person or not: behind other apps the core keeps no live connection. */
    fun awake(awake: Boolean) {
        bridge?.awake(awake)
    }

    suspend fun signOut() {
        val bridge = bridge ?: return
        try {
            bridge.signOut()
        } catch (_: Throwable) {
            // Here it is over in any case: the core forgot the sign-in before it asked the server.
        }
        signedOut(null)
    }

    fun close() {
        changes.close()
        bridge?.close()
        bridge = null
    }
}
