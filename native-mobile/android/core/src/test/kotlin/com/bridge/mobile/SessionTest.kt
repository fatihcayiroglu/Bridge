package com.bridge.mobile

import com.bridge.core.AccountPage
import com.bridge.core.Bridge
import com.bridge.core.Changed
import com.bridge.core.Cue
import com.bridge.core.GameControl
import com.bridge.core.Stage
import com.bridge.core.Watcher
import com.bridge.core.inviteCode
import com.bridge.core.Link
import com.bridge.core.Opened
import com.bridge.core.Place
import com.bridge.core.SealedTrouble
import com.bridge.core.Trouble
import com.bridge.core.Vault
import com.bridge.core.cueSound
import com.bridge.core.serverAddress
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertInstanceOf
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows

/** What the Android Keystore would hold. */
class MemoryVault : Vault {
    val kept = mutableMapOf<String, String>()
    override fun read(name: String): String? = synchronized(kept) { kept[name] }
    override fun write(name: String, secret: String) { synchronized(kept) { kept[name] = secret } }
    override fun erase(name: String) { synchronized(kept) { kept.remove(name) } }
}

class MemoryAddress(var value: String? = null) : KeptAddress {
    override fun read() = value
    override fun write(address: String?) { value = address }
}

/** The Kotlin bindings, generated from rust/bridge-mobile, against the library built for this computer. */
class SessionTest {
    @Test
    fun `the core makes the sounds, short and never clipping, each its own`() {
        val made = Cue.entries.map { cueSound(it) }
        for ((cue, pcm) in Cue.entries.zip(made)) {
            val peak = pcm.maxOf { kotlin.math.abs(it.toInt()) }
            assertTrue(peak in 1501..32766, "$cue $peak")
            assertTrue(pcm.size <= 48_000 / 2, "$cue lasts at most half a second")
        }
        assertEquals(made.size, made.toSet().size)
    }

    @Test
    fun `the core is loaded and checks addresses`() {
        assertEquals("https://bridge.example", serverAddress(" Bridge.Example/ "))
        assertEquals("http://10.0.2.2:3000", serverAddress("http://10.0.2.2:3000"))
        assertThrows<Trouble.BadAddress> { serverAddress("http://bridge.example") }
        assertThrows<Trouble.BadAddress> { serverAddress("") }
    }

    @Test
    fun `an address that is not encrypted is said to be so`() {
        val refused = runCatching { serverAddress("http://bridge.example") }.exceptionOrNull()!!
        assertEquals(Problem.AddressPlain, addressProblem("http://bridge.example", refused).problem)
        val bad = runCatching { serverAddress("not an address") }.exceptionOrNull()!!
        assertEquals(Problem.BadAddress, addressProblem("not an address", bad).problem)
    }

    @Test
    fun `problems keep only what helps`() {
        assertEquals(Shown(Problem.Wait, seconds = 42), Trouble.Wait(42uL).shown())
        assertEquals(Problem.Refused, Trouble.Refused("X".repeat(500)).shown().problem)
        assertEquals(64, Trouble.Refused("X".repeat(500)).shown().code!!.length)
        assertEquals(Shown(Problem.Unexpected), IllegalStateException("stack and secrets").shown())
        assertEquals(Shown(Problem.SecondFactor), Trouble.SecondFactor().shown())
    }

    @Test
    fun `an account is made and a password set anew on the server's own page`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        assertEquals("https://bridge.example/?auth=register", session.accountPageOf("Bridge.Example", AccountPage.REGISTER))
        assertEquals("http://10.0.2.2:3000/?auth=forgot", session.accountPageOf("http://10.0.2.2:3000", AccountPage.FORGOT))
        assertNull(session.accountPageOf("http://bridge.example", AccountPage.REGISTER))
        assertEquals(Problem.AddressPlain, (session.screen.value as Screen.SignIn).problem!!.problem)
        session.close()
        scope.cancel()
    }

    @Test
    fun `an invite is read from its code or its pasted link`() = runBlocking {
        assertEquals("a1b2_-", inviteCode(" https://bridge.example/invite/a1b2_-?x=1 "))
        assertEquals("a1b2_-", inviteCode("a1b2_-"))
        assertNull(inviteCode("a b"))
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        assertNull(session.joinByInvite("a1b2"), "signed in nowhere: no server is joined")
        session.close()
        scope.cancel()
    }

    @Test
    fun `a link that opens the app names a place and never a sign-in`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        session.openLink("bridge://auth/callback?token=abc")
        assertNull(session.opened.value, "a sign-in is never read from a link")
        session.openLink("com.bridge.app://invite/a1b2")
        assertEquals(Opened.Invite("a1b2"), session.opened.value)
        session.followed()
        assertNull(session.opened.value)
        assertNull(session.placeOfLink(Opened.Direct("u1")), "signed in nowhere: it leads nowhere")
        session.close()
        scope.cancel()
    }

    @Test
    fun `pins and a search need a sign-in first`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        val channel = Place.Channel("s", "c")
        assertNull(session.pinned(channel))
        assertTrue(!session.pin(channel, "m", pinned = true))
        assertNull(session.search("s", "words"))
        assertNull(session.save(channel, "m"))
        assertNull(session.saved())
        assertTrue(!session.unsave("x"))
        assertNull(session.serverNotices("s"))
        assertNull(session.profile())
        assertNull(session.makeInvite("s"))
        assertNull(session.gameResults("s"))
        assertNull(session.joinTournament("s", "t"))
        assertTrue(!session.leaveServer("s"))
        assertTrue(!session.sendPictures(channel, listOf(com.bridge.core.Picture("a.jpg", "image/jpeg", byteArrayOf(1))), ""))
        assertTrue(!session.renameServer("s", "n"))
        assertNull(session.saveProfile("a", "", ""))
        assertNull(session.setDmFrom(com.bridge.core.DmFrom.FRIENDS))
        assertNull(session.setHidden(true))
        assertTrue(!session.setServerNotices("s", com.bridge.core.Notices.SILENT))
        session.close()
        scope.cancel()
    }

    @Test
    fun `signing out everywhere needs a sign-in first`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        assertTrue(!session.signOutEverywhere(), "signed in nowhere: nothing ends")
        session.close()
        scope.cancel()
    }

    @Test
    fun `a code for another device needs a server first`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        session.pairWithAnother("http://bridge.example")
        assertEquals(Problem.AddressPlain, (session.screen.value as Screen.SignIn).problem!!.problem)
        // Signed in nowhere: nothing to let in with.
        session.pairLook("BCDF-GHJK")
        assertEquals(LetIn(), session.letIn.value)
        session.close()
        scope.cancel()
    }

    @Test
    fun `the sessions of the account are read only when signed in, and a mark asks before it is made`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        assertEquals(false, session.loadDevices())
        assertEquals(false, session.endOtherDevices(unmarkedOnly = true))
        assertEquals(Devices(), session.devices.value)
        session.beginMark("other")
        assertEquals("other", session.devices.value.marking)
        // Nothing is sent without a sign-in, and the step stays open for the password.
        session.markDevice("Laptop", "pw", null)
        assertEquals("other", session.devices.value.marking)
        session.cancelMark()
        assertEquals(Devices(), session.devices.value)
        session.close()
        scope.cancel()
    }

    @Test
    fun `encrypted conversations need a sign-in and a folder of the app's own, and say so when either is missing`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val folder = java.nio.file.Files.createTempDirectory("sealed").toFile()
        val place = Place.Direct("dm", "u")
        for (session in listOf(Session(scope, MemoryVault(), MemoryAddress()), Session(scope, MemoryVault(), MemoryAddress(), folder.path))) {
            assertNull(session.sealedCode())
            assertNull(session.safetyCode(place))
            assertNull(session.sealedTrust(place))
            assertEquals(SealedTrouble.STORE, session.sealedAdmit("123"))
            assertEquals(SealedTrouble.STORE, session.sealedBegin(place))
            assertEquals(SealedTrouble.STORE, session.sealedRestart(place))
            assertEquals(SealedTrouble.STORE, session.sealedDecide(place, "1", true))
            session.close()
        }
        // Nothing is written before a sign-in: not a key, not a file.
        assertEquals(0, folder.listFiles()?.size ?: 0)
        folder.deleteRecursively()
        scope.cancel()
    }

    @Test
    fun `the ten games and the world come from the shared core, and nothing is drawn outside the world`() {
        val bridge = Bridge("https://bridge.example", MemoryVault(), object : Watcher {
            override fun changed(what: Changed) {}
        })
        val games = bridge.gameCatalog()
        assertEquals(10, games.size)
        assertEquals("mini-golf", games[0].id)
        assertEquals(GameControl.AIM, games[0].control)
        assertEquals(GameControl.DROP, games.first { it.id == "tower-chaos" }.control)
        assertTrue(games.none { it.id == "hide-and-seek" && it.watchable })
        assertEquals(Stage.OUT, bridge.play().stage)
        assertNull(bridge.picture(640u, 360u, false))
        bridge.setPlayLanguage("tr-TR")
        bridge.goToGame("tower-chaos", false)
        assertEquals(Stage.OUT, bridge.play().stage, "nobody walks outside the world")
        bridge.close()
    }

    @Test
    fun `conversations have names of their own`() {
        assertEquals("c:1", Place.Channel("s", "1").key)
        assertEquals("d:2", Place.Direct("2", "u").key)
        assertEquals("g:3", Place.Group("3").key)
    }

    @Test
    fun `without a kept server the first screen asks for one`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val session = Session(scope, MemoryVault(), MemoryAddress())
        session.start()
        assertEquals(Screen.SignIn(""), session.screen.value)
        session.signIn("http://bridge.example", "me", "pw")
        assertEquals(Problem.AddressPlain, (session.screen.value as Screen.SignIn).problem!!.problem)
        session.signIn("bridge.example", " ", "pw")
        assertEquals(Problem.Missing, (session.screen.value as Screen.SignIn).problem!!.problem)
        session.close()
        scope.cancel()
    }

    @Test
    fun `against a real server - sign in, stay signed in, talk, sign out`() = runBlocking {
        val url = System.getenv("BRIDGE_DEV_URL")
        val user = System.getenv("BRIDGE_DEV_USER")
        val password = System.getenv("BRIDGE_DEV_PASSWORD")
        assumeTrue(!url.isNullOrBlank() && !user.isNullOrBlank() && !password.isNullOrBlank(), "no server given")
        val vault = MemoryVault()
        val address = MemoryAddress()
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val first = Session(scope, vault, address)
        first.start()
        first.signIn(url!!, user!!, "not the password")
        assertEquals(Problem.WrongPassword, (first.screen.value as Screen.SignIn).problem!!.problem)
        assertTrue(vault.kept.isEmpty())
        first.signIn(url, user, password!!)
        val me = (first.screen.value as Screen.In).me
        assertEquals(user, me.username)
        assertEquals(1, vault.kept.size, "the sign-in is in the vault")
        assertNotNull(address.value)
        withTimeout(20_000) { while (first.link.value != Link.ONLINE) delay(100) }
        // Where this account is signed in: this phone first.
        assertTrue(first.loadDevices())
        val devices = first.devices.value.view!!
        assertTrue(devices.known)
        assertTrue(devices.sessions.first().current)
        val server = first.servers.value.firstOrNull()
        if (server != null) {
            first.loadChannels(server.id)
            val channel = first.channels.value[server.id].orEmpty().flatMap { it.channels }.firstOrNull { it.writes }
            if (channel != null) {
                val place = Place.Channel(server.id, channel.id)
                first.openTalk(place)
                val words = "Kotlin'den merhaba ${System.nanoTime()}"
                assertTrue(first.send(place, words, null))
                withTimeout(20_000) {
                    while (first.talks.value[place.key]?.messages?.any { it.words == words && it.mine } != true) delay(100)
                }
                first.leaveTalk()
            }
        }
        val cookie = vault.kept.values.single()
        first.close()

        // The app is started again.
        val again = Session(scope, vault, address)
        again.start()
        assertInstanceOf(Screen.In::class.java, again.screen.value)
        assertNotEquals(cookie, vault.kept.values.single(), "a refresh gives a new cookie")
        again.signOut()
        assertTrue(vault.kept.isEmpty())
        assertInstanceOf(Screen.SignIn::class.java, again.screen.value)
        again.close()

        val later = Session(scope, vault, address)
        later.start()
        val shown = later.screen.value as Screen.SignIn
        assertNull(shown.problem)
        later.close()
        scope.cancel()
    }
}
