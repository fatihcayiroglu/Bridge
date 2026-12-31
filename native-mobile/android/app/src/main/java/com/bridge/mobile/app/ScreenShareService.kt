package com.bridge.mobile.app

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.view.Surface
import android.view.WindowManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.bridge.core.ScreenShare
import com.bridge.core.VideoCodec
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import java.util.UUID
import kotlin.math.max

/** Only a fresh system result can launch capture. Neither the result nor the call-bound share is kept on disk. */
class ScreenShareService : Service() {
    enum class Status { IDLE, STARTING, SHARING, STOPPING, FAILED }

    companion object {
        private const val CHANNEL = "screen-sharing"
        private const val NOTICE = 8
        private const val TICKET = "ticket"
        private const val STOP = "stop"
        private val mutableStatus = MutableStateFlow(Status.IDLE)
        val status = mutableStatus.asStateFlow()

        private data class Pending(val ticket: String, val consent: Intent, val share: ScreenShare)
        // Accessed on the main thread, from the activity's result and this non-exported service.
        private var pending: Pending? = null

        fun start(context: Context, consent: Intent, share: ScreenShare) {
            if (mutableStatus.value in listOf(Status.STARTING, Status.SHARING, Status.STOPPING)) return
            val request = Pending(UUID.randomUUID().toString(), consent, share)
            pending = request
            mutableStatus.value = Status.STARTING
            try {
                ContextCompat.startForegroundService(
                    context,
                    Intent(context, ScreenShareService::class.java).putExtra(TICKET, request.ticket),
                )
            } catch (_: Exception) {
                pending = null
                mutableStatus.value = Status.FAILED
            }
        }

        fun stop(context: Context) {
            mutableStatus.value = Status.STOPPING
            if (!context.stopService(Intent(context, ScreenShareService::class.java))) {
                mutableStatus.value = Status.IDLE
            }
        }
    }

    private val main = Handler(Looper.getMainLooper())
    private var projection: MediaProjection? = null
    private var share: ScreenShare? = null
    private var failed = false
    private var worker: Thread? = null
    @Volatile private var going = false
    private val callback = object : MediaProjection.Callback() {
        // The system stopped capture (including revocation, a locked screen or starting another projection).
        override fun onStop() {
            going = false
            share?.revoke()
            stopSelf()
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) { stopSelf(); return START_NOT_STICKY }
        val request = pending
        if (request == null || intent?.getStringExtra(TICKET) != request.ticket) {
            if (!going) stopSelf()
            return START_NOT_STICKY
        }
        pending = null
        share = request.share
        try {
            // On Android 14 this must happen AFTER user consent and BEFORE obtaining the projection.
            val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
            ServiceCompat.startForeground(this, NOTICE, notification(), type)
            val manager = getSystemService(MediaProjectionManager::class.java)
            val capture = manager.getMediaProjection(Activity.RESULT_OK, request.consent)
                ?: error("projection unavailable")
            projection = capture
            capture.registerCallback(callback, main)
            val metrics = resources.displayMetrics
            val (w, h) = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bounds = getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
                bounds.width() to bounds.height()
            } else metrics.widthPixels to metrics.heightPixels
            // Stay within H.264 baseline level 3.1 even for very large, square or portrait displays.
            val longest = max(1, max(w, h))
            val width = max(16, (w.toLong() * 960 / longest / 16 * 16).toInt())
            val height = max(16, (h.toLong() * 960 / longest / 16 * 16).toInt())
            going = true
            worker = Thread({ write(capture, request.share, width, height, metrics.densityDpi) }, "bridge-screen-writer").apply { start() }
        } catch (_: Exception) {
            failed = true
            stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun notification(): Notification {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.call_screen_on), NotificationManager.IMPORTANCE_LOW),
        )
        val stop = PendingIntent.getService(this, NOTICE,
            Intent(this, ScreenShareService::class.java).setAction(STOP), PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(getString(R.string.call_screen_sharing))
            .setOngoing(true)
            .addAction(0, getString(R.string.call_screen_off), stop)
            .build()
    }

    // One projection result permits one virtual display on Android 14+. A codec change replaces its surface,
    // never creates a second display or reuses the permission intent.
    private fun write(capture: MediaProjection, source: ScreenShare, width: Int, height: Int, density: Int) {
        var display: VirtualDisplay? = null
        var encoder: MediaCodec? = null
        var input: Surface? = null
        fun releaseEncoder() {
            runCatching { display?.surface = null }
            encoder?.let {
                runCatching { it.stop() }
                runCatching { it.release() }
            }
            encoder = null
            runCatching { input?.release() }
            input = null
        }
        var failedWriting = false
        try {
            if (!going || !runBlocking { source.start(width.toUInt(), height.toUInt()) }) {
                failedWriting = going
                return
            }
            var turn: UInt? = null
            var config = ByteArray(0)
            var lastAt = -1L
            var wholeAt = 0L
            val info = MediaCodec.BufferInfo()
            while (going) {
                val ask = source.ask() ?: break
                if (turn != ask.turn) {
                    releaseEncoder()
                    val mime = when (ask.codec) {
                        VideoCodec.H264 -> MediaFormat.MIMETYPE_VIDEO_AVC
                        VideoCodec.VP8 -> MediaFormat.MIMETYPE_VIDEO_VP8
                    }
                    val format = MediaFormat.createVideoFormat(mime, width, height).apply {
                        setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
                        setInteger(MediaFormat.KEY_BIT_RATE, 1_200_000)
                        setInteger(MediaFormat.KEY_FRAME_RATE, 15)
                        setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
                        if (ask.codec == VideoCodec.H264) {
                            setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                            setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel31)
                        }
                    }
                    val made = MediaCodec.createEncoderByType(mime)
                    encoder = made
                    made.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                    val surface = made.createInputSurface()
                    input = surface
                    made.start()
                    if (!going) break
                    val existing = display
                    if (existing == null) {
                        display = capture.createVirtualDisplay("Bridge screen", width, height, density,
                            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, main)
                            ?: error("virtual display unavailable")
                    } else existing.surface = surface
                    turn = ask.turn
                    config = ByteArray(0)
                    lastAt = -1L
                    wholeAt = 0L
                    main.post { if (going) mutableStatus.value = Status.SHARING }
                }
                val now = encoder ?: break
                val at = android.os.SystemClock.elapsedRealtime()
                if (ask.whole && at - wholeAt >= 500) {
                    now.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
                    wholeAt = at
                }
                val index = now.dequeueOutputBuffer(info, 20_000)
                if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    if (ask.codec == VideoCodec.H264) {
                        config = (0..1).fold(ByteArray(0)) { bytes, i ->
                            val csd = now.outputFormat.getByteBuffer("csd-$i")?.duplicate()
                            if (csd == null) bytes else bytes + ByteArray(csd.remaining()).also { csd.get(it) }
                        }
                    }
                    continue
                }
                if (index < 0) continue
                val bytes = try {
                    if (info.size <= 0 || info.size > 4 * 1024 * 1024) ByteArray(0)
                    else now.getOutputBuffer(index)?.let { buffer ->
                        buffer.position(info.offset)
                        ByteArray(info.size).also { buffer.get(it) }
                    } ?: ByteArray(0)
                } finally { now.releaseOutputBuffer(index, false) }
                if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) {
                    if (bytes.isNotEmpty()) config = bytes
                    continue
                }
                if (!going || bytes.isEmpty()) continue
                val whole = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
                val data = if (whole && ask.codec == VideoCodec.H264) config + bytes else bytes
                val lasts = if (lastAt < 0) 67 else ((info.presentationTimeUs - lastAt) / 1_000).coerceIn(1, 1000).toInt()
                lastAt = info.presentationTimeUs
                source.written(ask.codec, ask.turn, data, whole, lasts.toUInt())
            }
        } catch (_: Exception) {
            failedWriting = going
        } finally {
            going = false
            source.revoke()
            runCatching { releaseEncoder() }
            runCatching { display?.release() }
            main.post {
                failed = failed || failedWriting
                stopSelf()
            }
            runBlocking { source.stop() }
        }
    }

    override fun onDestroy() {
        going = false
        share?.revoke()
        mutableStatus.value = Status.STOPPING
        projection?.let {
            runCatching { it.unregisterCallback(callback) }
            runCatching { it.stop() }
        }
        projection = null
        val source = share
        share = null
        // Do not block the application's main thread while the network closes its producer.
        val writing = worker
        worker = null
        val app = application as BridgeApplication
        app.scope.launch(Dispatchers.IO) {
            try {
                source?.stop()
                writing?.join()
            } finally {
                main.post { mutableStatus.value = if (failed) Status.FAILED else Status.IDLE }
            }
        }
        super.onDestroy()
    }
}
