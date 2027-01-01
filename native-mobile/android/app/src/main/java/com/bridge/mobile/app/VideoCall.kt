package com.bridge.mobile.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.params.OutputConfiguration
import android.hardware.camera2.params.SessionConfiguration
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.view.Surface
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import com.bridge.core.VideoCodec
import com.bridge.mobile.Session
import java.util.concurrent.Executor

/** A camera, for a video call: Material's "videocam", which the icons of this app's build leave out. */
val VideoCallIcon: ImageVector by lazy {
    ImageVector.Builder(name = "VideoCall", defaultWidth = 24.dp, defaultHeight = 24.dp, viewportWidth = 24f, viewportHeight = 24f)
        .addPath(
            PathParser().parsePathString("M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z").toNodes(),
            fill = SolidColor(Color.Black),
        )
        .build()
}

/** The codecs of the pictures in their system's names. */
private fun VideoCodec.mime(): String = when (this) {
    VideoCodec.VP8 -> MediaFormat.MIMETYPE_VIDEO_VP8
    VideoCodec.H264 -> MediaFormat.MIMETYPE_VIDEO_AVC
}

/** What this phone's MediaCodec reads and writes. A chip's H.264 is written rather than anything in software. */
object PhoneCodecs {
    fun tell(session: Session) {
        val infos = MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos
        fun has(codec: VideoCodec, encoder: Boolean) =
            infos.any { it.isEncoder == encoder && it.supportedTypes.any { type -> type.equals(codec.mime(), ignoreCase = true) } }
        fun chip(codec: VideoCodec) = infos.any { info ->
            info.isEncoder && info.supportedTypes.any { it.equals(codec.mime(), ignoreCase = true) } && byChip(info)
        }
        val read = VideoCodec.entries.filter { has(it, encoder = false) }
        val write = VideoCodec.entries.filter { has(it, encoder = true) }
            .sortedBy { if (it == VideoCodec.H264 && chip(it)) 0 else 1 }
        session.setVideoCodecs(read, write)
    }

    private fun byChip(info: MediaCodecInfo): Boolean = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> info.isHardwareAccelerated
        // Before Android 10 the software ones are the system's own, by name.
        else -> !info.name.startsWith("OMX.google.") && !info.name.startsWith("c2.android.")
    }
}

/**
 * The camera in a call: Camera2 shows it on the surface of the screen and on the input surface of MediaCodec, which
 * writes it in the codec the core asks for. Only while the call's screen is shown: the system gives the camera to
 * no app behind others.
 */
class CameraWriter(private val context: Context, private val session: Session) {
    private companion object {
        const val WIDTH = 640
        const val HEIGHT = 480
        const val BITS = 800_000
        const val RATE = 30
        /** The least time between two pictures that stand for themselves asked of the writer. */
        const val WHOLE_EVERY_MS = 500L
    }

    private val thread = HandlerThread("bridge-camera").apply { start() }
    private val handler = Handler(thread.looper)
    private val executor = Executor { handler.post(it) }

    @Volatile
    private var going = false
    private var device: CameraDevice? = null
    private var capture: CameraCaptureSession? = null
    private var preview: Surface? = null
    private var input: Surface? = null
    private var size = Size(WIDTH, HEIGHT)
    private var writer: Thread? = null

    /** Whether the system allows the camera. */
    fun allowed(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED

    /** Opens the camera; `onTrouble` is told when it could not, on the camera's thread. */
    fun start(onTrouble: (CameraTrouble) -> Unit) {
        if (going) return
        if (!allowed()) return onTrouble(CameraTrouble.NOT_ALLOWED)
        val manager = context.getSystemService(CameraManager::class.java)
        val ids = manager.cameraIdList
        val id = ids.firstOrNull {
            manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_FRONT
        } ?: ids.firstOrNull() ?: return onTrouble(CameraTrouble.NONE)
        val map = manager.getCameraCharacteristics(id).get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
        // The largest that is no larger than VGA, in the camera's own sizes for MediaCodec.
        size = map?.getOutputSizes(MediaCodec::class.java)
            ?.filter { it.width <= WIDTH && it.height <= HEIGHT }
            ?.maxByOrNull { it.width * it.height }
            ?: Size(WIDTH, HEIGHT)
        going = true
        // Asked again here: the permission can be taken back while the screen is shown.
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            going = false
            return onTrouble(CameraTrouble.NOT_ALLOWED)
        }
        manager.openCamera(
            id,
            object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    if (!going) return camera.close()
                    device = camera
                    writer = Thread({ write(onTrouble) }, "bridge-camera-writer").apply { start() }
                }

                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    stop()
                }

                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    stop()
                    onTrouble(CameraTrouble.FAILED)
                }
            },
            handler,
        )
    }

    /** Where the camera is shown on the screen; `null` once it is gone. */
    fun showOn(texture: SurfaceTexture?) {
        handler.post {
            val old = preview
            preview = texture?.let {
                it.setDefaultBufferSize(size.width, size.height)
                Surface(it)
            }
            // The camera is pointed again, at the writer and the new surface, before the old one goes.
            input?.let { shoot(it) }
            old?.release()
        }
    }

    fun stop() {
        going = false
        writer?.let { if (it !== Thread.currentThread()) it.join(1_000) }
        writer = null
        handler.post {
            capture?.close()
            capture = null
            input = null
            device?.close()
            device = null
        }
    }

    fun close() {
        stop()
        handler.post {
            preview?.release()
            preview = null
        }
        thread.quitSafely()
    }

    /** The writer: its codec as the core asks, set up again when the core asks for another one. */
    private fun write(onTrouble: (CameraTrouble) -> Unit) {
        val codec = kotlinx.coroutines.runBlocking { session.startCamera(size.width, size.height) }
        if (codec == null) {
            if (going) onTrouble(CameraTrouble.FAILED)
            going = false
            return
        }
        var turn = UInt.MAX_VALUE
        var encoder: MediaCodec? = null
        var config = ByteArray(0)
        var lastAt = -1L
        var wholeAskedAt = 0L
        val info = MediaCodec.BufferInfo()
        try {
            while (going) {
                val ask = session.cameraAsk() ?: break
                if (ask.turn != turn) {
                    encoder?.let { release(it) }
                    encoder = encoderFor(ask.codec) ?: run {
                        onTrouble(CameraTrouble.FAILED)
                        return
                    }
                    turn = ask.turn
                    config = ByteArray(0)
                }
                val now = encoder ?: break
                if (ask.whole && System.currentTimeMillis() - wholeAskedAt > WHOLE_EVERY_MS) {
                    now.setParameters(Bundle().apply { putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0) })
                    wholeAskedAt = System.currentTimeMillis()
                }
                val index = now.dequeueOutputBuffer(info, 20_000)
                if (index < 0) continue
                val buffer = now.getOutputBuffer(index)
                val bytes = ByteArray(info.size)
                buffer?.position(info.offset)
                buffer?.get(bytes, 0, info.size)
                now.releaseOutputBuffer(index, false)
                if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) {
                    // H.264's parameter sets: sent before every picture that stands for itself.
                    config = bytes
                    continue
                }
                if (bytes.isEmpty()) continue
                val whole = info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME != 0
                val data = if (whole && ask.codec == VideoCodec.H264) config + bytes else bytes
                val lasts = if (lastAt < 0) 1_000 / RATE else ((info.presentationTimeUs - lastAt) / 1_000).toInt()
                lastAt = info.presentationTimeUs
                session.cameraWritten(ask.codec, data, whole, lasts)
            }
        } catch (_: IllegalStateException) {
            // The codec or the camera was taken away.
            if (going) onTrouble(CameraTrouble.FAILED)
        } finally {
            encoder?.let { release(it) }
            going = false
            handler.post {
                capture?.close()
                capture = null
                input = null
            }
            kotlinx.coroutines.runBlocking { session.stopCamera() }
        }
    }

    /** A writer of `codec` whose input surface the camera draws on. */
    private fun encoderFor(codec: VideoCodec): MediaCodec? = try {
        val format = MediaFormat.createVideoFormat(codec.mime(), size.width, size.height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, BITS)
            setInteger(MediaFormat.KEY_FRAME_RATE, RATE)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
            // What every reader of the room reads: the constrained baseline the server offers (42e01f).
            if (codec == VideoCodec.H264) {
                setInteger(MediaFormat.KEY_PROFILE, MediaCodecInfo.CodecProfileLevel.AVCProfileBaseline)
                setInteger(MediaFormat.KEY_LEVEL, MediaCodecInfo.CodecProfileLevel.AVCLevel31)
            }
        }
        val encoder = MediaCodec.createEncoderByType(codec.mime())
        encoder.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val input = encoder.createInputSurface()
        encoder.start()
        handler.post { shoot(input) }
        encoder
    } catch (_: Exception) {
        null
    }

    /** Points the camera at the writer, and at the screen while it is shown. */
    private fun shoot(input: Surface) {
        this.input = input
        val camera = device ?: return
        capture?.close()
        val targets = listOfNotNull(input, preview)
        val ready = object : CameraCaptureSession.StateCallback() {
            override fun onConfigured(made: CameraCaptureSession) {
                if (!going) return made.close()
                capture = made
                val request = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD)
                targets.forEach { request.addTarget(it) }
                made.setRepeatingRequest(request.build(), null, handler)
            }

            override fun onConfigureFailed(made: CameraCaptureSession) {
                made.close()
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val outputs = targets.map { OutputConfiguration(it) }
            camera.createCaptureSession(SessionConfiguration(SessionConfiguration.SESSION_REGULAR, outputs, executor, ready))
        } else {
            // Android 8 has only the older way.
            createSessionBeforeP(camera, targets, ready)
        }
    }

    // The only way on Android 8, which minSdk 26 includes; it is deprecated from Android 11, where the other is used.
    private fun createSessionBeforeP(camera: CameraDevice, targets: List<Surface>, ready: CameraCaptureSession.StateCallback) {
        camera.createCaptureSession(targets, ready, handler)
    }

    private fun release(encoder: MediaCodec) {
        try {
            encoder.stop()
        } catch (_: IllegalStateException) {
        }
        encoder.release()
    }
}

enum class CameraTrouble { NOT_ALLOWED, NONE, FAILED }

/**
 * The others' pictures: taken from the core as they came and read by MediaCodec straight onto each tile's surface.
 * A reader begins with a picture that stands for itself; one that loses its way asks for another.
 */
class PictureReader(private val session: Session) {
    private class Reader(val surface: Surface) {
        var codec: VideoCodec? = null
        var decoder: MediaCodec? = null
        var at = 0L
    }

    private val readers = HashMap<String, Reader>()
    private val lock = Any()

    @Volatile
    private var going = true
    private val thread = Thread(::read, "bridge-call-pictures").apply { start() }

    /** A tile shows the pictures of `producerId` on `texture`; `null` once it is gone. */
    fun showOn(producerId: String, texture: SurfaceTexture?) {
        synchronized(lock) {
            readers.remove(producerId)?.let {
                end(it)
                it.surface.release()
            }
            if (texture != null) {
                readers[producerId] = Reader(Surface(texture))
                session.askWholePicture(producerId)
            }
        }
    }

    fun close() {
        going = false
        thread.join(1_000)
        synchronized(lock) {
            readers.values.forEach {
                end(it)
                it.surface.release()
            }
            readers.clear()
        }
    }

    private fun read() {
        while (going) {
            val pictures = session.callPictures()
            if (pictures.isEmpty()) {
                synchronized(lock) { readers.values.forEach { show(it) } }
                Thread.sleep(10)
                continue
            }
            synchronized(lock) {
                for (picture in pictures) {
                    val reader = readers[picture.producerId] ?: continue
                    if (!take(reader, picture.codec, picture.data, picture.whole)) {
                        end(reader)
                        reader.decoder = null
                        session.askWholePicture(picture.producerId)
                    }
                }
                readers.values.forEach { show(it) }
            }
        }
    }

    private fun take(reader: Reader, codec: VideoCodec, data: ByteArray, whole: Boolean): Boolean {
        if (reader.decoder == null || reader.codec != codec) {
            if (!whole) return false
            reader.decoder?.let { end(reader) }
            reader.decoder = try {
                MediaCodec.createDecoderByType(codec.mime()).apply {
                    configure(MediaFormat.createVideoFormat(codec.mime(), 640, 480), reader.surface, null, 0)
                    start()
                }
            } catch (_: Exception) {
                return false
            }
            reader.codec = codec
        }
        val decoder = reader.decoder ?: return false
        return try {
            val index = decoder.dequeueInputBuffer(10_000)
            // The reader is behind: what follows would refer to what goes.
            if (index < 0) return false
            val buffer = decoder.getInputBuffer(index) ?: return false
            buffer.clear()
            if (data.size > buffer.capacity()) return false
            buffer.put(data)
            reader.at += 33_333
            decoder.queueInputBuffer(index, 0, data.size, reader.at, 0)
            true
        } catch (_: IllegalStateException) {
            false
        }
    }

    /** Puts what was read on the tile. */
    private fun show(reader: Reader) {
        val decoder = reader.decoder ?: return
        val info = MediaCodec.BufferInfo()
        try {
            while (true) {
                val index = decoder.dequeueOutputBuffer(info, 0)
                if (index < 0) break
                decoder.releaseOutputBuffer(index, true)
            }
        } catch (_: IllegalStateException) {
            end(reader)
            reader.decoder = null
        }
    }

    private fun end(reader: Reader) {
        reader.decoder?.let {
            try {
                it.stop()
            } catch (_: IllegalStateException) {
            }
            it.release()
        }
        reader.decoder = null
    }
}
