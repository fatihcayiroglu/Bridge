package com.bridge.mobile.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.bridge.mobile.Session
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * Holds a voice call, in a channel or between two people, while the app is behind others (a foreground service, as the system asks of anything that keeps
 * the microphone): the microphone and the speaker run here, and the core keeps its connection while the call lasts.
 * It ends by itself with the call.
 */
class CallService : Service() {
    companion object {
        private const val SHOWN = 7
        private const val CHANNEL = "calls"
        private const val NAME = "name"

        /** After the core joined a call: the service keeps it going. */
        fun start(context: Context, channelName: String) {
            val intent = Intent(context, CallService::class.java).putExtra(NAME, channelName)
            ContextCompat.startForegroundService(context, intent)
        }
    }

    private var audio: CallAudio? = null
    private var watching: Job? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val app = application as BridgeApplication
        val hears = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        // Without the microphone the call is only heard; the system allows a microphone service only with it. Before
        // Android 11 a service in front may use the microphone without saying so, and before Android 10 it names no kind.
        val kind = when {
            hears && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            else -> 0
        }
        ServiceCompat.startForeground(this, SHOWN, shown(intent?.getStringExtra(NAME).orEmpty()), kind)
        if (audio == null) audio = CallAudio(this, app.session, hears).also { it.start() }
        if (watching == null) {
            watching = app.scope.launch {
                combine(app.session.call, app.session.ring) { call, ring -> call == null && ring == null }
                    .collect { over -> if (over) stopSelf() }
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        watching?.cancel()
        audio?.stop()
        audio = null
        super.onDestroy()
    }

    private fun shown(channelName: String): Notification {
        val manager = getSystemService(NotificationManager::class.java)
        // Every Android Bridge runs on (8 and later, minSdk 26) shows a notice only through its channel.
        val channel = NotificationChannel(CHANNEL, getString(R.string.call_channel), NotificationManager.IMPORTANCE_LOW)
        manager.createNotificationChannel(channel)
        val back = packageManager.getLaunchIntentForPackage(packageName)
        val tap = back?.let { PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE) }
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(getString(R.string.call_on))
            .setContentText("🔊 $channelName")
            .setOngoing(true)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setContentIntent(tap)
            .build()
    }
}

/**
 * The phone's microphone and speaker for the core: 48 kHz 16-bit, 20 ms at a time, the microphone mono and the speaker
 * for both ears (in the world, voices come from where people stand), with the system's voice processing
 * (VOICE_COMMUNICATION takes the speaker's echo and the noise out, as the web's getUserMedia does).
 */
class CallAudio(private val context: Context, private val session: Session, private val hears: Boolean) {
    private companion object {
        const val RATE = 48_000
        const val FRAME = 960
    }

    @Volatile
    private var going = true
    private val threads = mutableListOf<Thread>()
    private val sound = context.getSystemService(AudioManager::class.java)

    fun start() {
        sound.mode = AudioManager.MODE_IN_COMMUNICATION
        threads += Thread(::play, "bridge-call-speaker").apply { start() }
        if (hears) threads += Thread(::record, "bridge-call-microphone").apply { start() }
    }

    fun stop() {
        going = false
        threads.forEach { it.join(500) }
        threads.clear()
        sound.mode = AudioManager.MODE_NORMAL
    }

    /** Whether the call wants the microphone now: a stage's listener has none, so none is opened for it. */
    private fun wanted() = session.call.value?.listening != true

    private fun record() {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return
        while (going) {
            // A microphone the system would not open is asked for again a moment later, not at once.
            if (wanted()) recordWhileWanted()
            if (going) Thread.sleep(100)
        }
    }

    private fun recordWhileWanted() {
        // Asked here too: the permission can be taken back while a call goes on.
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return
        val least = AudioRecord.getMinBufferSize(RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        val mic = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            maxOf(least, FRAME * 2 * 4),
        )
        if (mic.state != AudioRecord.STATE_INITIALIZED) {
            mic.release()
            return
        }
        val frame = ByteArray(FRAME * 2)
        mic.startRecording()
        try {
            while (going && wanted()) {
                val read = mic.read(frame, 0, frame.size)
                if (read > 0) session.microphone(if (read == frame.size) frame.copyOf() else frame.copyOf(read))
            }
        } finally {
            mic.stop()
            mic.release()
        }
    }

    private fun play() {
        val least = AudioTrack.getMinBufferSize(RATE, AudioFormat.CHANNEL_OUT_STEREO, AudioFormat.ENCODING_PCM_16BIT)
        val speaker = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build(),
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setSampleRate(RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .build(),
            )
            .setTransferMode(AudioTrack.MODE_STREAM)
            .setBufferSizeInBytes(maxOf(least, FRAME * 4 * 3))
            .build()
        speaker.play()
        try {
            while (going) {
                // Blocks while the system's buffer is full: that keeps the pace of 20 ms.
                val next = session.speakerStereo(FRAME)
                speaker.write(next, 0, next.size)
            }
        } finally {
            speaker.stop()
            speaker.release()
        }
    }
}
