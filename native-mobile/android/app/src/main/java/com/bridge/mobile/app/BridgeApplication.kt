package com.bridge.mobile.app

import android.app.Application
import android.content.Context
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.bridge.mobile.KeptAddress
import com.bridge.mobile.Session
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** The address of the last server: not a secret, so in the app's preferences. */
class PrefsAddress(context: Context) : KeptAddress {
    private val prefs = context.getSharedPreferences("bridge.app", Context.MODE_PRIVATE)
    override fun read(): String? = prefs.getString("server", null)
    override fun write(address: String?) {
        prefs.edit().apply { if (address == null) remove("server") else putString("server", address) }.apply()
    }
}

/** The themes a phone offers; [System] follows the phone's light or dark. */
enum class Look { System, Light, Dark, Midnight, Aurora, Amoled, Contrast }

class BridgeApplication : Application() {
    /** One session for the whole app: it outlives the activity when the phone turns. */
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    lateinit var session: Session
        private set
    lateinit var lock: AppLock
        private set

    private val _look = MutableStateFlow(Look.System)
    val look: StateFlow<Look> = _look.asStateFlow()

    override fun onCreate() {
        super.onCreate()
        val prefs = getSharedPreferences("bridge.app", MODE_PRIVATE)
        _look.value = runCatching { Look.valueOf(prefs.getString("look", null) ?: "System") }.getOrDefault(Look.System)
        // The encrypted conversations live in a folder that backups leave out: the key that opens them stays in the
        // Keystore of this phone, so a copy elsewhere could never be opened.
        lock = AppLock(this)
        session = Session(scope, KeystoreVault(this), PrefsAddress(this), java.io.File(noBackupFilesDir, "sealed").path)
        val notices = LocalNotices(this)
        session.onNotice = { from, words, data -> notices.show(from, words, data) }
        scope.launch { session.start() }
        // Behind other apps there is no live connection; pushed notices say what happens meanwhile.
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) = session.awake(true)
            override fun onStop(owner: LifecycleOwner) {
                session.awake(false)
                lock.leave()
            }
        })
    }

    fun choose(look: Look) {
        _look.value = look
        getSharedPreferences("bridge.app", MODE_PRIVATE).edit().putString("look", look.name).apply()
    }
}
