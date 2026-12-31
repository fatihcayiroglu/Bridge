package com.bridge.mobile.app

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.util.LruCache
import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import com.bridge.core.Attached
import com.bridge.core.FileBytes
import com.bridge.mobile.Session
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * What a message carries (A5): a picture is drawn in the conversation, any other file is a button that hands it to an
 * app of the system. The bytes come from the core, which fetches only this server's own uploads with the sign-in.
 */
@Composable
internal fun AttachmentView(a: Attached, session: Session) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val p = LocalPalette.current
    val open: () -> Unit = {
        scope.launch {
            val file = session.openAttachment(a) ?: return@launch
            Opened.show(context, file)
        }
    }
    if (!a.picture) {
        TextButton(onClick = open) {
            Text("📎 ${a.name}", color = p.mention, style = MaterialTheme.typography.bodySmall)
        }
        return
    }
    var drawn by remember(a.url) { mutableStateOf(Opened.cached(a.url)) }
    var failed by remember(a.url) { mutableStateOf(false) }
    LaunchedEffect(a.url) {
        if (drawn != null) return@LaunchedEffect
        val file = session.openAttachment(a, quiet = true)
        val bitmap = file?.takeIf { it.picture }?.let { withContext(Dispatchers.Default) { Opened.decode(it.bytes) } }
        if (bitmap == null) failed = true else {
            Opened.keep(a.url, bitmap)
            drawn = bitmap
        }
    }
    val shown = drawn
    when {
        shown != null -> Image(
            bitmap = shown,
            contentDescription = a.name,
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .padding(vertical = 4.dp)
                .widthIn(max = 280.dp)
                .heightIn(max = 280.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable(role = Role.Image, onClickLabel = stringResource(R.string.file_open), onClick = open),
        )
        failed -> TextButton(onClick = open) {
            Text("📎 ${a.name}", color = p.mention, style = MaterialTheme.typography.bodySmall)
        }
        else -> Text("📎 ${a.name}", color = p.muted, style = MaterialTheme.typography.bodySmall)
    }
}

internal object Opened {
    /** The longest side a picture is decoded to for the conversation; it is shown at most 280 dp wide. */
    private const val SIDE = 1024
    private val pictures = object : LruCache<String, ImageBitmap>(32) {}

    fun cached(url: String): ImageBitmap? = pictures.get(url)

    fun keep(url: String, bitmap: ImageBitmap) {
        pictures.put(url, bitmap)
    }

    /** Decoded no larger than needed, so that a large photo costs a phone no more memory than a small one. */
    fun decode(bytes: ByteArray): ImageBitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= SIDE) sample *= 2
        val options = BitmapFactory.Options().apply { inSampleSize = sample }
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)?.asImageBitmap()
    }

    /**
     * Hands the file to an app of the system to show. It is written to this app's own cache, the one before it is
     * let go, and the app gets only the right to read that one file.
     */
    suspend fun show(context: Context, file: FileBytes) {
        val uri = withContext(Dispatchers.IO) {
            runCatching {
                val dir = File(context.cacheDir, "opened").apply { mkdirs() }
                dir.listFiles()?.forEach { it.delete() }
                val kept = File(dir, file.name)
                kept.writeBytes(file.bytes)
                FileProvider.getUriForFile(context, "${context.packageName}.pictures", kept)
            }.getOrNull()
        }
        if (uri == null) {
            // A full phone, or a name the file system would not take after all.
            Toast.makeText(context, R.string.file_unavailable, Toast.LENGTH_LONG).show()
            return
        }
        val view = Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, file.kind.ifBlank { "application/octet-stream" })
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        try {
            context.startActivity(Intent.createChooser(view, file.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) {
            Toast.makeText(context, R.string.file_no_app, Toast.LENGTH_LONG).show()
        }
    }
}
