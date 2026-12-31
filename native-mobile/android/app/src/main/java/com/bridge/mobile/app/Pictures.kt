package com.bridge.mobile.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AddCircle
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.core.content.FileProvider
import com.bridge.core.Picture
import java.io.ByteArrayOutputStream
import java.io.File

/** As many as a message may carry; the core refuses more. */
internal const val PICTURES_AT_MOST = 10

/**
 * Pictures for a channel (S8): one taken now with the phone's own camera app, or up to ten chosen with the system's
 * picker. Neither needs a permission of this app: the camera app and the picker ask for what they need themselves,
 * and only what the person chose comes here.
 */
@Composable
internal fun PictureButton(enabled: Boolean, onPictures: (List<Uri>) -> Unit) {
    val context = LocalContext.current
    var menu by rememberSaveable { mutableStateOf(false) }
    var shot by rememberSaveable { mutableStateOf<String?>(null) }
    val take = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { taken ->
        val uri = shot?.let(Uri::parse)
        shot = null
        if (taken && uri != null) onPictures(listOf(uri))
    }
    val choose = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(PICTURES_AT_MOST)) { uris ->
        if (uris.isNotEmpty()) onPictures(uris.take(PICTURES_AT_MOST))
    }
    Box {
        IconButton(onClick = { menu = true }, enabled = enabled) {
            Icon(Icons.Filled.AddCircle, contentDescription = stringResource(R.string.pictures_choose))
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
            DropdownMenuItem(
                text = { Text(stringResource(R.string.picture_take)) },
                onClick = {
                    menu = false
                    val uri = Pictures.newShot(context)
                    shot = uri.toString()
                    take.launch(uri)
                },
            )
            DropdownMenuItem(
                text = { Text(stringResource(R.string.pictures_choose)) },
                onClick = {
                    menu = false
                    choose.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                },
            )
        }
    }
}

internal object Pictures {
    /** The kinds the server takes as they are; any other picture is sent as a JPEG made from it. */
    private val TAKEN = setOf("image/jpeg", "image/png", "image/webp", "image/gif")

    /** Where the camera app puts the one picture it takes; the one before is let go first. */
    fun newShot(context: Context): Uri {
        val dir = File(context.cacheDir, "camera").apply { mkdirs() }
        dir.listFiles()?.forEach { it.delete() }
        val file = File(dir, "shot-${System.currentTimeMillis()}.jpg")
        return FileProvider.getUriForFile(context, "${context.packageName}.pictures", file)
    }

    /** The picture as it is sent; null where it cannot be read. Not on the main thread. */
    fun read(context: Context, uri: Uri): Picture? = try {
        val resolver = context.contentResolver
        val kind = resolver.getType(uri)?.lowercase() ?: "image/jpeg"
        val bytes = resolver.openInputStream(uri)?.use { it.readBytes() }
        val name = uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "picture"
        when {
            bytes == null || bytes.isEmpty() -> null
            kind in TAKEN -> Picture(name, kind, bytes)
            else -> BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { bitmap ->
                val out = ByteArrayOutputStream()
                bitmap.compress(Bitmap.CompressFormat.JPEG, 90, out)
                bitmap.recycle()
                Picture(name.substringBeforeLast('.') + ".jpg", "image/jpeg", out.toByteArray())
            }
        }
    } catch (_: Exception) {
        null
    } finally {
        // A taken picture is this app's own and goes once it is read.
        if (uri.authority == "${context.packageName}.pictures") {
            runCatching { context.contentResolver.delete(uri, null, null) }
        }
    }
}
