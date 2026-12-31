package com.bridge.mobile.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.view.View
import com.bridge.core.Cue
import com.bridge.core.cueSound
import com.bridge.core.quietNow
import java.time.LocalTime

/**
 * Bridge's sounds on Android: the core's notes (the same as the web's and the desktop's), on the stream of
 * notification sounds, so the ringer switch and "do not disturb" of the phone decide whether they are heard.
 * The same words are said to TalkBack, also when the phone is silent.
 */
class Cues(private val context: Context) {
    private val made = HashMap<Cue, ShortArray>()

    private val attributes = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_NOTIFICATION_EVENT)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()

    private val format = AudioFormat.Builder()
        .setSampleRate(RATE)
        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
        .build()

    fun play(cue: Cue, from: String, view: View?) {
        view?.announceForAccessibility(words(cue, from))
        // In the quiet hours the words are still said to TalkBack; only the sound waits.
        if (QuietHours(context).now()) return
        val pcm = made.getOrPut(cue) { cueSound(cue).toShortArray() }
        val track = runCatching {
            AudioTrack.Builder()
                .setAudioAttributes(attributes)
                .setAudioFormat(format)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .setBufferSizeInBytes(pcm.size * 2)
                .build()
        }.getOrNull() ?: return
        track.write(pcm, 0, pcm.size)
        track.notificationMarkerPosition = pcm.size
        track.setPlaybackPositionUpdateListener(object : AudioTrack.OnPlaybackPositionUpdateListener {
            override fun onMarkerReached(t: AudioTrack) = t.release()
            override fun onPeriodicNotification(t: AudioTrack) = Unit
        })
        runCatching { track.play() }.onFailure { track.release() }
    }

    fun words(cue: Cue, from: String): String = when (cue) {
        Cue.MESSAGE -> context.getString(R.string.cue_message, from.ifBlank { context.getString(R.string.cue_somebody) })
        Cue.CONNECT_LOST -> context.getString(R.string.cue_connect_lost)
        Cue.CONNECT_BACK -> context.getString(R.string.cue_connect_back)
    }

    private companion object {
        /** That of the core's sounds (bridge-mobile's CUE_RATE). */
        const val RATE = 48_000
    }
}

/**
 * The quiet hours of this phone (A10), kept on it only, as the web keeps its own: no message sounds between [from] and
 * [until], minutes of the day in local time; past midnight it goes on into the next day (the core's rule, quietNow).
 */
class QuietHours(context: Context) {
    private val prefs = context.getSharedPreferences("bridge.app", Context.MODE_PRIVATE)

    val on: Boolean get() = prefs.getBoolean("quiet_on", false)
    val from: Int get() = prefs.getInt("quiet_from", 22 * 60)
    val until: Int get() = prefs.getInt("quiet_until", 8 * 60)

    fun set(on: Boolean = this.on, from: Int = this.from, until: Int = this.until) {
        prefs.edit().putBoolean("quiet_on", on).putInt("quiet_from", from).putInt("quiet_until", until).apply()
    }

    fun now(): Boolean {
        if (!on) return false
        val time = LocalTime.now()
        return quietNow(from.toUInt(), until.toUInt(), (time.hour * 60 + time.minute).toUInt())
    }
}
