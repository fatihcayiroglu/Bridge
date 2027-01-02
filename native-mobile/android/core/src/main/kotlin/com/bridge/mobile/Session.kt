package com.bridge.mobile

import com.bridge.core.Answer
import com.bridge.core.Attached
import com.bridge.core.Bridge
import com.bridge.core.PageEditView
import com.bridge.core.CourseRow
import com.bridge.core.Authenticator
import com.bridge.core.SecurityView
import com.bridge.core.CallEnd
import com.bridge.core.CallView
import com.bridge.core.CallPicture
import com.bridge.core.CameraAsk
import com.bridge.core.ScreenShare
import com.bridge.core.VideoCodec
import com.bridge.core.SoundHeard
import com.bridge.core.SoundPlayer
import com.bridge.core.SoundRow
import com.bridge.core.StageAct
import com.bridge.core.StageSaid
import com.bridge.core.StageView
import com.bridge.core.RingEnd
import com.bridge.core.RingView
import com.bridge.core.Changed
import com.bridge.core.Cue
import com.bridge.core.ChannelSection
import com.bridge.core.DirectRow
import com.bridge.core.Entered
import com.bridge.core.EventRow
import com.bridge.core.FileBytes
import com.bridge.core.Found
import com.bridge.core.InboxFilter
import com.bridge.core.InboxView
import com.bridge.core.MessageRow
import com.bridge.core.Frame
import com.bridge.core.GameInfo
import com.bridge.core.GamePress
import com.bridge.core.DmFrom
import com.bridge.core.Gesture
import com.bridge.core.Link
import com.bridge.core.ResultsView
import com.bridge.core.TournamentRow
import com.bridge.core.LookPart
import com.bridge.core.ReportWhy
import com.bridge.core.Profile
import com.bridge.core.Notices
import com.bridge.core.BotRow
import com.bridge.core.NotesView
import com.bridge.core.PostRow
import com.bridge.core.ThreadView
import com.bridge.core.PageView
import com.bridge.core.TaskRow
import com.bridge.core.LinkPlace
import com.bridge.core.Opened
import com.bridge.core.PairAsk
import com.bridge.core.PairOffer
import com.bridge.core.Paired
import com.bridge.core.PeopleView
import com.bridge.core.Person
import com.bridge.core.Picture
import com.bridge.core.Place
import com.bridge.core.PollRow
import com.bridge.core.PackageShelf
import com.bridge.core.PackageView
import com.bridge.core.PlayView
import com.bridge.core.SavedRow
import com.bridge.core.SealedTrouble
import com.bridge.core.SealedTrust
import com.bridge.core.ServerRow
import com.bridge.core.SessionsView
import com.bridge.core.TalkView
import com.bridge.core.Vault
import com.bridge.core.Watcher
import com.bridge.core.AccountPage
import com.bridge.core.accountPage
import com.bridge.core.openedLink
import com.bridge.core.openedNotice
import com.bridge.core.serverAddress
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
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
    /** This device asks to be let in by another one: the code, and where it stands. */
    data class Pair(
        val address: String,
        val offer: PairOffer? = null,
        val read: Boolean = false,
        val ended: Paired? = null,
        val problem: Shown? = null,
    ) : Screen
}

/** Letting another device in from this one: the code typed, what the server says asks, and what came of it. */
data class LetIn(
    val ask: PairAsk? = null,
    val secondFactor: Boolean = false,
    val busy: Boolean = false,
    val problem: Shown? = null,
    /** The device that was let in or refused, by the words the screens have for it. */
    val done: Done? = null,
) {
    enum class Done { Allowed, Refused }
}

/**
 * Where this account is signed in and which sessions are the person's own devices (the desktop's Sessions page):
 * the list as the server last gave it, the session being marked, and what came of the last step.
 */
data class Devices(
    /** `null` until the list was read once. */
    val view: SessionsView? = null,
    val busy: Boolean = false,
    val problem: Shown? = null,
    /** The session whose mark asks for the password again. */
    val marking: String? = null,
    val secondFactor: Boolean = false,
    val done: Done? = null,
) {
    enum class Done { Ended, EndedOthers, EndedUnmarked, Marked, Unmarked }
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
    /** The app's own folder for encrypted conversations, kept out of backups; `null` keeps them off on this phone. */
    private val sealedDir: String? = null,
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
    private val _devices = MutableStateFlow(Devices())
    val devices: StateFlow<Devices> = _devices.asStateFlow()
    /** Friends, requests and blocked people (NATIVE-PARITY A6, A10), as the core last read them. */
    private val _people = MutableStateFlow(PeopleView(loaded = false, friends = emptyList(), asking = emptyList(), blocked = emptyList()))
    val people: StateFlow<PeopleView> = _people.asStateFlow()
    /** The world of a voice channel and its match, as the core last said; `null` before it was asked once. */
    private val _play = MutableStateFlow<PlayView?>(null)
    val play: StateFlow<PlayView?> = _play.asStateFlow()
    /** The voice call this phone is in, as the core last said; `null` out of one. */
    private val _call = MutableStateFlow<CallView?>(null)
    val call: StateFlow<CallView?> = _call.asStateFlow()
    /** How the last call ended, when it was not left. */
    private val _callEnded = MutableStateFlow<CallEnd?>(null)
    val callEnded: StateFlow<CallEnd?> = _callEnded.asStateFlow()
    /** The stage this phone is at; its sound is [call]. */
    private val _stage = MutableStateFlow<StageView?>(null)
    val stage: StateFlow<StageView?> = _stage.asStateFlow()
    /** What the stage said once about this person's role, until the screen has said it. */
    private val _stageSaid = MutableStateFlow<StageSaid?>(null)
    val stageSaid: StateFlow<StageSaid?> = _stageSaid.asStateFlow()
    /** Who played a sound of the soundboard in the call last, until the screen has said it. */
    private val _soundHeard = MutableStateFlow<SoundHeard?>(null)
    val soundHeard: StateFlow<SoundHeard?> = _soundHeard.asStateFlow()
    /** The page being written, as the core last said (rust/bridge-mobile/src/page_edit.rs); null when none is open. */
    private val _pageEdit = MutableStateFlow<PageEditView?>(null)
    val pageEdit: StateFlow<PageEditView?> = _pageEdit.asStateFlow()
    /** A call between two people, as the core last said. */
    private val _ring = MutableStateFlow<RingView?>(null)
    val ring: StateFlow<RingView?> = _ring.asStateFlow()
    /** Why the last call between two people ended, when it was not hung up here. */
    private val _ringEnded = MutableStateFlow<RingEnd?>(null)
    val ringEnded: StateFlow<RingEnd?> = _ringEnded.asStateFlow()
    /** What the last action of a conversation could not do; cleared by the next one. */
    private val _problem = MutableStateFlow<Shown?>(null)
    val problem: StateFlow<Shown?> = _problem.asStateFlow()

    /** A sound is due (the core decides when, rust/bridge-mobile/src/cues.rs); `from` names who wrote. */
    var onSound: ((Cue, String) -> Unit)? = null

    /** A direct or group message came while the app is behind others yet connected (a call keeps it so): who wrote,
     *  its words (empty when encrypted or without words) and the ids a tap leads by, as a pushed notice's. */
    var onNotice: ((String, String, Map<String, String>) -> Unit)? = null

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
            is Changed.People -> _people.value = bridge.people()
            is Changed.Play -> _play.value = bridge.play()
            is Changed.Call -> {
                _call.value = bridge.call()
                bridge.callEnded()?.let { _callEnded.value = it }
                lookAtStage(bridge)
                bridge.soundHeard()?.let { _soundHeard.value = it }
            }
            // The pictures themselves are taken by the call screen's reader as often as it shows them.
            is Changed.CallPicture -> {}
            is Changed.Ring -> {
                _ring.value = bridge.ring()
                bridge.ringEnded()?.let { _ringEnded.value = it }
            }
            is Changed.Talk -> _talks.update { it + (what.place.key to bridge.talk(what.place)) }
            is Changed.PageEdit -> _pageEdit.value = bridge.pageEditing()
            is Changed.SignedOut -> signedOut(Shown(Problem.SignedOut))
            is Changed.Sound -> onSound?.invoke(what.cue, what.from)
            is Changed.Notice -> onNotice?.invoke(what.from, what.words, what.data)
        }
    }

    private fun signedOut(problem: Shown?) {
        _servers.value = emptyList()
        _channels.value = emptyMap()
        _directs.value = emptyList()
        _talks.value = emptyMap()
        _people.value = PeopleView(loaded = false, friends = emptyList(), asking = emptyList(), blocked = emptyList())
        _devices.value = Devices()
        _play.value = null
        _call.value = null
        _stage.value = null
        _stageSaid.value = null
        _soundHeard.value = null
        _ring.value = null
        _pageEdit.value = null
        _link.value = Link.RESTING
        _screen.value = Screen.SignIn(bridge?.address() ?: kept.read().orEmpty(), problem)
    }

    private fun open(address: String): Bridge {
        val now = bridge
        if (now != null && now.address() == address) return now
        now?.close()
        return Bridge(address, vault, watcher).also { made ->
            bridge = made
            sealedDir?.let { made.keepSealedIn(it) }
        }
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

    /**
     * The server's own page for making an account or setting a forgotten password anew, opened in the browser as on the
     * desktop; null, with the problem on the sign-in screen, where the address is not one to sign in to.
     */
    fun accountPageOf(typed: String, page: AccountPage): String? = try {
        accountPage(typed, page)
    } catch (e: Throwable) {
        _screen.value = Screen.SignIn(typed, addressProblem(typed, e))
        null
    }

    private var pairing: Job? = null

    /** Shows a code for this device on the server typed in the sign-in form, and waits for another device to allow it. */
    fun pairWithAnother(typed: String) {
        val address = try {
            serverAddress(typed)
        } catch (e: Throwable) {
            _screen.value = Screen.SignIn(typed, addressProblem(typed, e))
            return
        }
        pairing?.cancel()
        _screen.value = Screen.Pair(typed)
        pairing = scope.launch {
            try {
                val bridge = open(address)
                var offer = bridge.pairBegin()
                _screen.value = Screen.Pair(typed, offer)
                while (true) {
                    delay(2_000)
                    when (val now = bridge.pairWait()) {
                        is Paired.Waiting -> _screen.value = Screen.Pair(typed, offer, read = now.read)
                        is Paired.In -> {
                            kept.write(address)
                            entered(now.me)
                            return@launch
                        }
                        else -> {
                            _screen.value = Screen.Pair(typed, offer, ended = now)
                            return@launch
                        }
                    }
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Throwable) {
                _screen.value = Screen.Pair(typed, problem = e.shown())
            }
        }
    }

    /** Gives the code up and goes back to the sign-in form. */
    fun stopPairing() {
        pairing?.cancel()
        pairing = null
        val bridge = bridge
        if (bridge != null) scope.launch { runCatching { bridge.pairCancel() } }
        backToSignIn()
    }

    private val _letIn = MutableStateFlow(LetIn())
    val letIn: StateFlow<LetIn> = _letIn.asStateFlow()

    fun letInAgain() {
        _letIn.value = LetIn()
    }

    /** Looks up the code of another device (typed, or the link its squares hold). */
    suspend fun pairLook(code: String) {
        val bridge = bridge ?: return
        _letIn.value = LetIn(busy = true)
        _letIn.value = try {
            LetIn(ask = bridge.pairLook(code))
        } catch (e: Throwable) {
            LetIn(problem = e.shown())
        }
    }

    /** Lets the device that was looked at in; the password again, or with two-factor sign-in a code of the app. */
    suspend fun pairAllow(password: String, second: String?) {
        val bridge = bridge ?: return
        val now = _letIn.value
        val ask = now.ask ?: return
        _letIn.value = now.copy(busy = true, problem = null)
        _letIn.value = try {
            bridge.pairAllow(ask.code, password, second)
            LetIn(ask = ask, done = LetIn.Done.Allowed)
        } catch (e: Throwable) {
            val shown = e.shown()
            now.copy(busy = false, problem = shown, secondFactor = now.secondFactor || shown.problem == Problem.SecondFactor)
        }
    }

    /** The code this phone shows, to be let into encrypted conversations by another device of the person. */
    suspend fun sealedCode(): String? = bridge?.sealedCode()

    /** Lets another device of the person in by its code; `null` when it was let in. */
    // Without a sign-in there is no device: the step is said to have failed, never to have been done.
    suspend fun sealedAdmit(code: String): SealedTrouble? {
        val bridge = bridge ?: return SealedTrouble.STORE
        return bridge.sealedAdmit(code)
    }

    /** Begins encryption in a conversation, after the person confirmed it; `null` when it was begun. */
    suspend fun sealedBegin(place: Place): SealedTrouble? {
        val bridge = bridge ?: return SealedTrouble.STORE
        val trouble = bridge.sealedBegin(place)
        _talks.update { it + (place.key to bridge.talk(place)) }
        return trouble
    }

    suspend fun sealedRestart(place: Place): SealedTrouble? {
        val bridge = bridge ?: return SealedTrouble.STORE
        return bridge.sealedRestart(place)
    }

    suspend fun sealedRejoin(place: Place) { bridge?.sealedRejoin(place) }

    suspend fun safetyCode(place: Place): String? = bridge?.safetyCode(place)

    suspend fun sealedTrust(place: Place): SealedTrust? = bridge?.sealedTrust(place)

    /** The codes were compared and are the same (`verified`), or the person goes on without comparing. */
    suspend fun sealedDecide(place: Place, code: String, verified: Boolean): SealedTrouble? {
        val bridge = bridge ?: return SealedTrouble.STORE
        return bridge.sealedDecide(place, code, verified)
    }

    /** Reads where this account is signed in. */
    suspend fun loadDevices() = devicesStep(null) { it.sessions() }

    /** Ends another session; this phone's own ends by signing out. */
    suspend fun endDevice(id: String) = devicesStep(Devices.Done.Ended) { it.endSession(id) }

    /** Ends every other session, or only those not marked as the person's devices. */
    suspend fun endOtherDevices(unmarkedOnly: Boolean) =
        devicesStep(if (unmarkedOnly) Devices.Done.EndedUnmarked else Devices.Done.EndedOthers) { it.endOtherSessions(unmarkedOnly) }

    /** Opens the step that marks a session as the person's device: it asks for the password again. */
    fun beginMark(id: String) {
        _devices.update { it.copy(marking = id, problem = null, done = null) }
    }

    fun cancelMark() {
        _devices.update { it.copy(marking = null, problem = null, secondFactor = false) }
    }

    /** Marks the session being marked, under a name or none; with two-factor sign-in a code of the app instead. */
    suspend fun markDevice(name: String, password: String, second: String?) {
        val id = _devices.value.marking ?: return
        val marked = devicesStep(Devices.Done.Marked) { it.trustSession(id, name, password, second) }
        if (marked) {
            _devices.update { it.copy(marking = null, secondFactor = false) }
        } else {
            _devices.update { it.copy(secondFactor = it.secondFactor || it.problem?.problem == Problem.SecondFactor) }
        }
    }

    /** Takes the mark off; nothing is asked again for that. */
    suspend fun unmarkDevice(id: String) = devicesStep(Devices.Done.Unmarked) { it.untrustSession(id) }

    private suspend fun devicesStep(done: Devices.Done?, step: suspend (Bridge) -> SessionsView): Boolean {
        val bridge = bridge ?: return false
        _devices.update { it.copy(busy = true, problem = null, done = null) }
        return try {
            val view = step(bridge)
            _devices.update { it.copy(view = view, busy = false, done = done) }
            true
        } catch (e: Throwable) {
            val shown = e.shown()
            _devices.update { it.copy(busy = false, problem = shown) }
            if (shown.problem == Problem.SignedOut) signedOut(shown)
            false
        }
    }

    suspend fun pairRefuse() {
        val bridge = bridge ?: return
        val ask = _letIn.value.ask ?: return
        _letIn.value = try {
            bridge.pairRefuse(ask.code)
            LetIn(ask = ask, done = LetIn.Done.Refused)
        } catch (e: Throwable) {
            _letIn.value.copy(problem = e.shown())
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

    private val _opened = MutableStateFlow<Opened?>(null)

    /** A link that opened the app, until the screen has followed it. */
    val opened: StateFlow<Opened?> = _opened.asStateFlow()

    /** The results of the games in a server; null where the server did not give them, and says why. */
    suspend fun gameResults(serverId: String): ResultsView? {
        val bridge = bridge ?: return null
        var results: ResultsView? = null
        attempt { results = bridge.gameResults(serverId) }
        return results
    }

    suspend fun tournaments(serverId: String): List<TournamentRow>? = cupStep { it.tournaments(serverId) }

    /** The game courses the community drew; null when they could not be read. */
    suspend fun gameCourses(serverId: String, game: String = "mini-golf"): List<CourseRow>? {
        val bridge = bridge ?: return null
        var rows: List<CourseRow>? = null
        attempt { rows = bridge.coursesForGame(serverId, game) }
        return rows
    }

    suspend fun joinTournament(serverId: String, id: String): List<TournamentRow>? = cupStep { it.joinTournament(serverId, id) }

    suspend fun leaveTournament(serverId: String, id: String): List<TournamentRow>? = cupStep { it.leaveTournament(serverId, id) }

    private suspend fun cupStep(step: suspend (Bridge) -> List<TournamentRow>): List<TournamentRow>? {
        val bridge = bridge ?: return null
        var rows: List<TournamentRow>? = null
        attempt { rows = step(bridge) }
        return rows
    }

    /** This person's profile as the server has it; null where it did not say, and says why. */
    suspend fun profile(): Profile? = profileStep { it.profile() }

    /** The server decides; the profile as it is after it, or null and why not. */
    suspend fun saveProfile(name: String, bio: String, pronouns: String): Profile? = profileStep { it.saveProfile(name, bio, pronouns) }

    suspend fun setDmFrom(who: DmFrom): Profile? = profileStep { it.setDmFrom(who) }

    suspend fun setHidden(hidden: Boolean): Profile? = profileStep { it.setHidden(hidden) }

    /** The account's security as the server has it now: two-factor, recovery codes, e-mail, passkeys. */
    suspend fun security(): SecurityView? = bridgeStep { it.security() }

    /** True once changed; the session stays, the others end. */
    suspend fun changePassword(old: String, new: String): Boolean = bridgeStep { it.changePassword(old, new) } != null

    suspend fun beginTwoFactor(password: String): Authenticator? = bridgeStep { it.beginTwoFactor(password) }

    /** The recovery codes, shown once. */
    suspend fun confirmTwoFactor(code: String): List<String>? = bridgeStep { it.confirmTwoFactor(code) }

    suspend fun endTwoFactor(password: String, code: String?): SecurityView? = bridgeStep { it.endTwoFactor(password, code) }

    suspend fun newRecoveryCodes(password: String, code: String?): List<String>? = bridgeStep { it.newRecoveryCodes(password, code) }

    suspend fun setEmail(address: String, password: String, code: String?): SecurityView? =
        bridgeStep { it.setEmail(address, password, code) }

    suspend fun resendEmail(): Boolean = bridgeStep { it.resendEmail() } != null

    suspend fun renamePasskey(id: String, name: String): SecurityView? = bridgeStep { it.renamePasskey(id, name) }

    /** True: removed; false: it is the last way in, and the server kept it; null: refused. */
    suspend fun removePasskey(id: String, password: String, code: String?): Boolean? =
        bridgeStep { it.removePasskey(id, password, code) }

    private suspend fun <T> bridgeStep(step: suspend (Bridge) -> T): T? {
        val bridge = bridge ?: return null
        var done: T? = null
        attempt { done = step(bridge) }
        return done
    }

    /** The profile's picture; null takes it away. */
    suspend fun setProfilePicture(picture: Picture?): Profile? = profileStep { it.setProfilePicture(picture) }

    private suspend fun profileStep(step: suspend (Bridge) -> Profile): Profile? {
        val bridge = bridge ?: return null
        var profile: Profile? = null
        attempt { profile = step(bridge) }
        // The name shown at the top follows the one just saved.
        if (profile != null) bridge.me()?.let { me -> if (_screen.value is Screen.In) _screen.value = Screen.In(me) }
        return profile
    }

    /** A link that lets someone into the server; null where the server did not make one, and says why. */
    /** The catalog's bots for a community; null where they could not be read. */
    suspend fun bots(serverId: String, words: String): List<BotRow>? = botStep { it.botsFor(serverId, words) }

    /** Adds a bot, agreeing to what it asks as it was shown. */
    suspend fun addBot(serverId: String, bot: BotRow): List<BotRow>? = botStep { it.addBot(serverId, bot) }

    suspend fun removeBot(serverId: String, botId: String): List<BotRow>? = botStep { it.removeBot(serverId, botId) }

    private suspend fun botStep(step: suspend (Bridge) -> List<BotRow>): List<BotRow>? {
        val bridge = bridge ?: return null
        var rows: List<BotRow>? = null
        return if (attempt { rows = step(bridge) }) rows else null
    }

    /** The packages of the marketplace of [kind] in [category] (all where empty) that answer [words], from [offset] on. */
    suspend fun packages(kind: String, words: String, category: String = "", offset: ULong = 0u): PackageShelf? =
        step { it.packages(kind, words, category, offset) }

    /** The categories of [kind], as the server names them. */
    suspend fun packageCategories(kind: String): List<String>? = step { it.packageCategories(kind) }

    /** One package, its file checked against the publisher's key on this phone. */
    suspend fun packageOf(id: String): PackageView? = step { it.packageOf(id) }

    /** Installs the package as it was shown; [newKey] agrees to the publisher's new key after the person was told. */
    suspend fun installPackage(shown: PackageView, newKey: Boolean): PackageView? = step { it.installPackage(shown, newKey) }

    suspend fun removePackage(shown: PackageView): PackageView? = step { it.removePackage(shown) }

    /** Makes a community named [name] from the template as it was shown. */
    suspend fun useTemplate(shown: PackageView, name: String): Boolean = step { it.useTemplate(shown, name) } != null

    private suspend fun <T> step(work: suspend (Bridge) -> T): T? {
        val bridge = bridge ?: return null
        var done: T? = null
        return if (attempt { done = work(bridge) }) done else null
    }

    /** The answers to a message of a channel, begun on first use; null where they could not be read. */
    suspend fun answersTo(messageId: String): ThreadView? = threadStep { it.answersTo(messageId) }

    suspend fun thread(threadId: String): ThreadView? = threadStep { it.threadOf(threadId) }

    /** Answers in a thread; the thread as it is then, or null where the server did not take it. */
    suspend fun answerIn(threadId: String, words: String): ThreadView? = threadStep { it.answerIn(threadId, words, null) }

    /** The posts of a forum channel; null where they could not be read. */
    suspend fun forum(channelId: String): List<PostRow>? {
        val bridge = bridge ?: return null
        var posts: List<PostRow>? = null
        return if (attempt { posts = bridge.forum(channelId) }) posts else null
    }

    suspend fun setPostPinned(threadId: String, pinned: Boolean): Boolean {
        val client = bridge ?: return false
        return attempt { client.setPostPinned(threadId, pinned) }
    }

    suspend fun setPostLocked(threadId: String, locked: Boolean): Boolean {
        val client = bridge ?: return false
        return attempt { client.setPostLocked(threadId, locked) }
    }

    suspend fun newPost(channelId: String, title: String, text: String): ThreadView? =
        threadStep { it.newPost(channelId, title, text) }

    private suspend fun threadStep(step: suspend (Bridge) -> ThreadView): ThreadView? {
        val bridge = bridge ?: return null
        var view: ThreadView? = null
        return if (attempt { view = step(bridge) }) view else null
    }

    /** The pages and tasks of a channel; null where they could not be read (the problem says why). */
    suspend fun notes(channelId: String): NotesView? = notesStep { it.notes(channelId) }

    suspend fun addTask(channelId: String, title: String): NotesView? = notesStep { it.addTask(channelId, title) }

    /** Ticks a task off or not; a task changed meanwhile is shown as it is now. */
    suspend fun tickTask(channelId: String, task: TaskRow, done: Boolean): NotesView? =
        notesStep { it.tickTask(channelId, task, done) }

    suspend fun page(channelId: String, id: String): PageView? {
        val bridge = bridge ?: return null
        var page: PageView? = null
        return if (attempt { page = bridge.pageOf(channelId, id) }) page else null
    }

    /** Opens a page to write in, together with whoever else types in it; false where it could not be opened. */
    suspend fun openPage(channelId: String, id: String): Boolean {
        val bridge = bridge ?: return false
        return attempt { _pageEdit.value = bridge.openPage(channelId, id) }
    }

    /**
     * The field now reads `text`, the caret `caret` UTF-16 units in. Answers the page as the core has it then, with
     * what others typed meanwhile; null where it was refused (the problem says why).
     */
    suspend fun editPage(text: String, caret: Int?): PageEditView? {
        val bridge = bridge ?: return null
        var view: PageEditView? = null
        return if (attempt { view = bridge.editPage(text, caret?.toUInt()) }) view.also { _pageEdit.value = it } else null
    }

    suspend fun retitlePage(title: String): Boolean {
        val bridge = bridge ?: return false
        return attempt { _pageEdit.value = bridge.retitlePage(title) }
    }

    /** Sends what waits and closes the page; answers how it was left (pending above zero: some was not sent). */
    suspend fun closePage(): PageEditView? {
        val bridge = bridge ?: return null
        val left = bridge.closePage()
        _pageEdit.value = null
        return left
    }

    private suspend fun notesStep(step: suspend (Bridge) -> NotesView): NotesView? {
        val bridge = bridge ?: return null
        var view: NotesView? = null
        return if (attempt { view = step(bridge) }) view else null
    }

    /** The polls of a channel; null where they could not be read (the problem says why). */
    suspend fun polls(channelId: String): List<PollRow>? = pollStep { it.polls(channelId) }

    /** Chooses an answer, or turns it over where several may be chosen; the polls as they are then. */
    suspend fun vote(channelId: String, pollId: String, choiceId: String): List<PollRow>? =
        pollStep { it.vote(channelId, pollId, choiceId) }

    /** Takes this account's vote back, where the poll allows it. */
    suspend fun unvote(channelId: String, pollId: String): List<PollRow>? = pollStep { it.unvote(channelId, pollId) }

    suspend fun createPoll(
        channelId: String, question: String, answers: String,
        several: Boolean, changeable: Boolean, minutes: UInt,
    ): PollRow? {
        val client = bridge ?: return null
        var made: PollRow? = null
        val ok = attempt { made = client.createPoll(channelId, question, answers, several, changeable, minutes) }
        return if (ok) made else null
    }

    private suspend fun pollStep(step: suspend (Bridge) -> List<PollRow>): List<PollRow>? {
        val bridge = bridge ?: return null
        var rows: List<PollRow>? = null
        return if (attempt { rows = step(bridge) }) rows else null
    }

    /** Mentions, replies and direct messages that wait for this account; null where it could not be read. */
    suspend fun inbox(filter: InboxFilter): InboxView? {
        val bridge = bridge ?: return null
        var view: InboxView? = null
        return if (attempt { view = bridge.inbox(filter) }) view else null
    }

    /** One thing is read, or with a null id everything; the inbox as it is then. */
    suspend fun inboxRead(id: String?, filter: InboxFilter): InboxView? {
        val bridge = bridge ?: return null
        var view: InboxView? = null
        val ok = attempt { view = if (id == null) bridge.inboxReadAll(filter) else bridge.inboxRead(id, filter) }
        return if (ok) view else null
    }

    /** A server's events still to come, the soonest first; null where they could not be read (the problem says why). */
    suspend fun events(serverId: String): List<EventRow>? {
        val bridge = bridge ?: return null
        var rows: List<EventRow>? = null
        return if (attempt { rows = bridge.events(serverId) }) rows else null
    }

    /** Gives, changes or, with null, takes back this account's answer; the events as they are then. */
    suspend fun answerEvent(serverId: String, eventId: String, answer: Answer?): List<EventRow>? {
        val bridge = bridge ?: return null
        var rows: List<EventRow>? = null
        return if (attempt { rows = bridge.answerEvent(serverId, eventId, answer) }) rows else null
    }

    suspend fun makeInvite(serverId: String): String? {
        val bridge = bridge ?: return null
        var link: String? = null
        attempt { link = bridge.makeInvite(serverId) }
        return link
    }

    /** The owner cannot leave, and is told so by the server. */
    suspend fun leaveServer(serverId: String): Boolean {
        val bridge = bridge ?: return false
        val left = attempt { bridge.leaveServer(serverId) }
        _servers.value = bridge.servers()
        return left
    }

    /** Only its owner may. */
    suspend fun renameServer(serverId: String, name: String): Boolean {
        val bridge = bridge ?: return false
        val renamed = attempt { bridge.renameServer(serverId, name) }
        _servers.value = bridge.servers()
        return renamed
    }

    /** How much a server tells this person; null where the server did not say, and says why. */
    suspend fun serverNotices(serverId: String): Notices? {
        val bridge = bridge ?: return null
        var notices: Notices? = null
        attempt { notices = bridge.serverNotices(serverId) }
        return notices
    }

    suspend fun setServerNotices(serverId: String, notices: Notices): Boolean {
        val bridge = bridge ?: return false
        return attempt { bridge.setServerNotices(serverId, notices) }
    }

    /** A channel's own rule: `first` is false while it is not known; `second` null follows the server. */
    suspend fun channelNotices(serverId: String, channelId: String): Pair<Boolean, Notices?> {
        val bridge = bridge ?: return false to null
        var notices: Notices? = null
        val read = attempt { notices = bridge.channelNotices(serverId, channelId) }
        return read to notices
    }

    /** `null` follows the server again. */
    suspend fun setChannelNotices(channelId: String, notices: Notices?): Boolean {
        val bridge = bridge ?: return false
        return attempt { bridge.setChannelNotices(channelId, notices) }
    }

    /** A link the system handed over; what is not a place is dropped. */
    /** A tapped notice: its ids lead where a link would, and nowhere else (rust/bridge-mobile/src/push.rs). */
    fun openNotice(data: Map<String, String>) {
        openedNotice(data)?.let { _opened.value = it }
    }

    fun openLink(url: String) {
        openedLink(url)?.let { _opened.value = it }
    }

    fun followed() {
        _opened.value = null
    }

    /** The conversation a link leads to among this person's own; null where there is none. */
    /** The conversation open last on this phone, as a link; null before any or after signing out. */
    fun lastPlace(): Opened? = bridge?.lastPlace()

    suspend fun placeOfLink(link: Opened): LinkPlace? {
        val bridge = bridge ?: return null
        var found: LinkPlace? = null
        attempt { found = bridge.placeOfLink(link) }
        return found
    }

    /** Joins the server of an invite, typed as its code or pasted as its link; gives its row once the server let in. */
    suspend fun joinByInvite(typed: String): ServerRow? {
        val bridge = bridge ?: return null
        var id: String? = null
        attempt { id = bridge.joinByInvite(typed) }
        _servers.value = bridge.servers()
        return id?.let { joined -> _servers.value.find { it.id == joined } }
    }

    /** The pinned messages of a channel, newest first; null where the server did not give them, and says why. */
    suspend fun pinned(channel: Place.Channel): List<MessageRow>? {
        val bridge = bridge ?: return null
        var rows: List<MessageRow>? = null
        attempt { rows = bridge.pinned(channel.channelId) }
        return rows
    }

    /** Pins a message of a channel or takes the pin away; the server decides whether this person may. */
    suspend fun pin(channel: Place.Channel, id: String, pinned: Boolean): Boolean {
        val bridge = bridge ?: return false
        return attempt { bridge.pin(channel.serverId, channel.channelId, id, pinned) }
    }

    /** Messages of a server with these words, best first; nothing for fewer than two letters. */
    suspend fun search(serverId: String, words: String): List<Found>? {
        val bridge = bridge ?: return null
        var found: List<Found>? = null
        attempt { found = bridge.search(serverId, words) }
        return found
    }

    /** Saves a message for later: true when saved now, false when it was saved already, null where it was not taken. */
    suspend fun save(place: Place, id: String): Boolean? {
        val bridge = bridge ?: return null
        var created: Boolean? = null
        attempt { created = bridge.save(place, id) }
        return created
    }

    /** The saved messages, newest first; null where the server did not give them, and says why. */
    suspend fun saved(): List<SavedRow>? {
        val bridge = bridge ?: return null
        var rows: List<SavedRow>? = null
        attempt { rows = bridge.saved() }
        return rows
    }

    /** Takes a saved message away from the list; the message stays where it was written. */
    /** Brings a saved message back to mind in so many minutes, or with null not at all; the list as it is then. */
    suspend fun remindSaved(id: String, inMinutes: UInt?): List<SavedRow>? {
        val bridge = bridge ?: return null
        var rows: List<SavedRow>? = null
        return if (attempt { rows = bridge.remindSaved(id, inMinutes) }) rows else null
    }

    suspend fun unsave(id: String): Boolean {
        val bridge = bridge ?: return false
        return attempt { bridge.unsave(id) }
    }

    suspend fun loadPeople() = peopleAction { it.loadPeople() }

    /** Each step is decided again by the server; the lists are read again after it. */
    suspend fun askFriend(username: String) = peopleAction { it.askFriend(username) }

    suspend fun answerFriend(requestId: String, accept: Boolean) = peopleAction { it.answerFriend(requestId, accept) }

    suspend fun removeFriend(userId: String) = peopleAction { it.removeFriend(userId) }

    suspend fun block(userId: String) = peopleAction { it.block(userId) }

    suspend fun unblock(userId: String) = peopleAction { it.unblock(userId) }

    private suspend fun peopleAction(action: suspend (Bridge) -> Unit): Boolean {
        val bridge = bridge ?: return false
        val ok = attempt { action(bridge) }
        _people.value = bridge.people()
        return ok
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

    /** Pictures to a channel, the words with the first; nothing goes when one of them is refused. */
    suspend fun sendPictures(place: Place, pictures: List<Picture>, words: String) =
        talkAction(place) { it.sendPictures(place, pictures, words) }

    /**
     * What a message carries, fetched with this sign-in from this server's uploads. [quiet] for a picture drawn in the
     * conversation: one that cannot be fetched is left out without a problem shown, as the web does.
     */
    suspend fun openAttachment(attached: Attached, quiet: Boolean = false): FileBytes? {
        val bridge = bridge ?: return null
        if (quiet) return runCatching { bridge.openAttachment(attached) }.getOrNull()
        var got: FileBytes? = null
        return if (attempt { got = bridge.openAttachment(attached) }) got else null
    }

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

    /** The ten games, in the order of the shared catalogue. */
    fun games(): List<GameInfo> = bridge?.gameCatalog().orEmpty()

    /** The language of the games' own lines, as the system has it (`tr`, `pt-BR`, ...). */
    fun playLanguage(tag: String) {
        bridge?.setPlayLanguage(tag)
    }

    /** Into the world of a voice channel: its voice room first, muted and deaf, then the world. */
    suspend fun enterWorld(serverId: String, channelId: String) {
        val bridge = bridge ?: return
        attempt { bridge.enterWorld(serverId, channelId) }
        _play.value = bridge.play()
    }

    fun leaveWorld() = playAction { it.leaveWorld() }

    /** Into the call of a voice channel, the microphone on; another call is left first. */
    suspend fun joinCall(serverId: String, channelId: String) {
        val bridge = bridge ?: return
        _callEnded.value = null
        attempt { bridge.joinCall(serverId, channelId) }
        _call.value = bridge.call()
        lookAtStage(bridge)
        bridge.callEnded()?.let { _callEnded.value = it }
    }

    suspend fun leaveCall() {
        val bridge = bridge ?: return
        bridge.leaveCall()
        _call.value = null
        _stage.value = null
        _play.value = bridge.play()
    }

    /** Deaf is muted too. */
    suspend fun setCallQuiet(muted: Boolean, deafened: Boolean) {
        val bridge = bridge ?: return
        attempt { bridge.setCallQuiet(muted, deafened) }
        _call.value = bridge.call()
    }

    /** Calls somebody, with pictures when [video]; a call in a voice channel is left first. */
    suspend fun ringPerson(userId: String, name: String, video: Boolean = false) {
        val bridge = bridge ?: return
        _ringEnded.value = null
        attempt { bridge.ringPerson(userId, name, video) }
        _ring.value = bridge.ring()
        _call.value = bridge.call()
    }

    suspend fun answerRing() {
        val bridge = bridge ?: return
        bridge.answerRing()
        _ring.value = bridge.ring()
        _call.value = bridge.call()
    }

    /** Declines the call that rings, gives up calling, or hangs up. */
    suspend fun hangUp() {
        val bridge = bridge ?: return
        bridge.hangUp()
        _ring.value = bridge.ring()
    }

    fun setRingMuted(muted: Boolean) {
        val bridge = bridge ?: return
        bridge.setRingMuted(muted)
        _ring.value = bridge.ring()
    }

    fun forgetRingEnded() {
        _ringEnded.value = null
    }

    /** Who is talking changes all the time: a call screen asks again as often as it shows it. */
    fun refreshCall() {
        val bridge = bridge ?: return
        _call.value = bridge.call()
        lookAtStage(bridge)
    }

    /** Which codecs this phone's system reads and writes, the one it would rather write first. Told before a call. */
    fun setVideoCodecs(read: List<VideoCodec>, write: List<VideoCodec>) {
        bridge?.setVideoCodecs(read, write)
    }

    /** Turns the camera on in the call: the codec to begin writing in; `null` with no call, or when it could not. */
    suspend fun startCamera(width: Int, height: Int): VideoCodec? {
        val bridge = bridge ?: return null
        var codec: VideoCodec? = null
        attempt { codec = bridge.startCamera(width.toUInt(), height.toUInt()) }
        _call.value = bridge.call()
        _ring.value = bridge.ring()
        return codec
    }

    suspend fun stopCamera() {
        val bridge = bridge ?: return
        bridge.stopCamera()
        _call.value = bridge.call()
        _ring.value = bridge.ring()
    }

    /** Bound to the present call before the system's capture dialog is opened. */
    fun prepareScreen(): ScreenShare? = bridge?.prepareScreen()

    /** What the camera's writer is asked for now; `null` when the camera is off. */
    fun cameraAsk(): CameraAsk? = bridge?.cameraAsk()

    /** A picture the camera's writer wrote; `false`: not taken. */
    fun cameraWritten(codec: VideoCodec, data: ByteArray, whole: Boolean, lastsMs: Int): Boolean =
        bridge?.cameraWritten(codec, data, whole, lastsMs.coerceAtLeast(0).toUInt()) ?: false

    /** The others' pictures that came since this was last asked, oldest first. */
    fun callPictures(): List<CallPicture> = bridge?.callPictures().orEmpty()

    /** The reader lost its way: a picture that stands for itself is asked of the sender. */
    fun askWholePicture(producerId: String) {
        bridge?.askWholePicture(producerId)
    }

    private fun lookAtStage(bridge: Bridge) {
        val stage = bridge.stage()
        stage?.said?.let { _stageSaid.value = it }
        _stage.value = stage
    }

    /** Onto a stage as a listener, hearing it; a call or another stage is left first. */
    suspend fun enterStage(serverId: String, channelId: String) {
        val bridge = bridge ?: return
        _callEnded.value = null
        attempt { bridge.enterStage(serverId, channelId) }
        _call.value = bridge.call()
        lookAtStage(bridge)
        bridge.callEnded()?.let { _callEnded.value = it }
    }

    suspend fun leaveStage() {
        val bridge = bridge ?: return
        bridge.leaveStage()
        _call.value = null
        _stage.value = null
    }

    /** A hand, speaking or listening, and for who manages the stage: who speaks, its topic, whether it is live. */
    suspend fun stageAct(act: StageAct) {
        val bridge = bridge ?: return
        attempt { bridge.stageAct(act) }
        lookAtStage(bridge)
    }

    fun forgetStageSaid() {
        _stageSaid.value = null
    }

    /** The sounds of a server's soundboard and every server's own, found by their words. */
    suspend fun sounds(serverId: String, search: String): List<SoundRow>? {
        val bridge = bridge ?: return null
        var found: List<SoundRow>? = null
        attempt { found = bridge.sounds(serverId, search) }
        return found
    }

    /** Plays a sound into the call, for everybody in it. */
    suspend fun playSound(soundId: String): Boolean {
        val bridge = bridge ?: return false
        return attempt { bridge.playSound(soundId) }
    }

    fun soundPlayers(): List<SoundPlayer> = bridge?.soundPlayers().orEmpty()

    fun hushSoundsOf(userId: String, hushed: Boolean) {
        bridge?.hushSoundsOf(userId, hushed)
    }

    fun forgetSoundHeard() {
        _soundHeard.value = null
    }

    /** 48 kHz mono 16-bit little-endian samples of the microphone; on the recording thread. */
    fun microphone(pcm: ByteArray) {
        bridge?.microphone(pcm)
    }

    /** The next [count] samples for the speaker, the same way; on the playing thread. */
    fun speaker(count: Int): ByteArray = bridge?.speaker(count.toUInt()) ?: ByteArray(count * 2)

    /** The same for both ears, left then right: in the world of the call's channel, voices come from where people stand. */
    fun speakerStereo(count: Int): ByteArray = bridge?.speakerStereo(count.toUInt()) ?: ByteArray(count * 4)

    /** For the others to see; nobody sees it at a game. */
    fun gesture(gesture: Gesture) = playAction { it.gesture(gesture) }

    fun reportInWorld(userId: String, why: ReportWhy) = playAction { it.reportInWorld(userId, why) }

    /** The next choice of one part of the look; the account keeps it. */
    fun changeLook(part: LookPart) = playAction { it.changeLook(part) }

    /** The server decides whether this person may. */
    fun removeFromWorld(userId: String) = playAction { it.removeFromWorld(userId) }

    fun goToGame(game: String, watch: Boolean) = playAction { it.goToGame(game, watch) }

    fun joinMatch() = playAction { it.joinMatch() }

    fun startRound() = playAction { it.startRound() }

    /** A community course or the built-in one (null). */
    fun startRoundOn(courseId: String?) = playAction { it.startRoundOn(courseId) }

    fun leaveGame() = playAction { it.leaveGame() }

    fun press(press: GamePress) = playAction { it.press(press) }

    fun followNext() = playAction { it.followNext() }

    /** What is held: a stick (right +x, down +z, up to 1 long), jump and action. Changes nothing a screen shows. */
    fun hold(x: Double, z: Double, jump: Boolean, action: Boolean) {
        bridge?.hold(x, z, jump, action)
    }

    /** The picture of the world or the match now, for a screen of this many points; drawn by the core. */
    fun picture(width: Int, height: Int, calm: Boolean): Frame? =
        bridge?.picture(width.coerceAtLeast(1).toUInt(), height.coerceAtLeast(1).toUInt(), calm)

    private fun playAction(action: (Bridge) -> Unit) {
        val bridge = bridge ?: return
        action(bridge)
        _play.value = bridge.play()
    }

    fun clearProblem() {
        _problem.value = null
    }

    /** In front of a person or not: behind other apps the core keeps no live connection. */
    fun awake(awake: Boolean) {
        bridge?.awake(awake)
    }

    /** Here and on every other device of the account; where the server did not answer, this phone stays signed in and says so. */
    suspend fun signOutEverywhere(): Boolean {
        val bridge = bridge ?: return false
        _devices.update { it.copy(busy = true, problem = null, done = null) }
        return try {
            bridge.signOutEverywhere()
            signedOut(null)
            true
        } catch (e: Throwable) {
            val shown = e.shown()
            _devices.update { it.copy(busy = false, problem = shown) }
            if (shown.problem == Problem.SignedOut) signedOut(shown)
            false
        }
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
