package com.bridge.mobile.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.view.View
import com.bridge.core.Cue
import com.bridge.core.cueSound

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
