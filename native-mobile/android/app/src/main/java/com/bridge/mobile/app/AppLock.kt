package com.bridge.mobile.app

import android.app.Activity
import android.content.Context
import android.hardware.biometrics.BiometricManager
import android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG
import android.hardware.biometrics.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * The lock of the app (S7): off unless the person turns it on. While it is on, Bridge is covered whenever it comes back
 * from behind other apps, until the system itself has seen the person: a fingerprint or face, or else the screen lock
 * of the phone, so that nobody is ever locked out by a sensor. Bridge sees nothing of it but yes or no.
 */
class AppLock(context: Context) {
    private val prefs = context.getSharedPreferences("bridge.app", Context.MODE_PRIVATE)
    private val _on = MutableStateFlow(prefs.getBoolean(KEY, false))
    val on: StateFlow<Boolean> = _on.asStateFlow()
    private val _locked = MutableStateFlow(_on.value)
    val locked: StateFlow<Boolean> = _locked.asStateFlow()

    /** Only where the phone has a strong sensor or a screen lock to fall back on, from Android 11 on. */
    fun offered(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return false
        val manager = context.getSystemService(BiometricManager::class.java) ?: return false
        return manager.canAuthenticate(BIOMETRIC_STRONG or DEVICE_CREDENTIAL) == BiometricManager.BIOMETRIC_SUCCESS
    }

    /** Turned on only after the system has seen the person once, so that it is known to work on this phone. */
    fun choose(activity: Activity, on: Boolean, title: String) {
        if (!on) {
            set(false)
            return
        }
        ask(activity, title) { seen -> if (seen) set(true) }
    }

    /** Behind other apps: covered again until the person is seen. */
    fun leave() {
        if (_on.value) _locked.value = true
    }

    fun unlock(activity: Activity, title: String) {
        if (!_on.value) {
            _locked.value = false
            return
        }
        ask(activity, title) { seen -> if (seen) _locked.value = false }
    }

    private fun set(on: Boolean) {
        prefs.edit().putBoolean(KEY, on).apply()
        _on.value = on
        if (!on) _locked.value = false
    }

    private fun ask(activity: Activity, title: String, done: (Boolean) -> Unit) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            done(false)
            return
        }
        val prompt = BiometricPrompt.Builder(activity)
            .setTitle(title)
            .setAllowedAuthenticators(BIOMETRIC_STRONG or DEVICE_CREDENTIAL)
            .build()
        prompt.authenticate(
            CancellationSignal(),
            activity.mainExecutor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = done(true)

                // A wrong finger is told by the system itself and may be tried again; only the end of the ask counts.
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) = done(false)
            },
        )
    }

    private companion object {
        const val KEY = "lock"
    }
}
