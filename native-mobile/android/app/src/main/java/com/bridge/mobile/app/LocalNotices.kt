package com.bridge.mobile.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * Messages that come while the app is behind others yet connected (a call keeps it so), shown as the system's own
 * notices, as the Capacitor app did with its local notifications (S2). Shown only where notices are allowed; in quiet
 * hours without a sound. A tap opens the app where the notice's ids lead, as a pushed one's would.
 */
internal class LocalNotices(private val context: Context) {
    private val quiet = QuietHours(context)

    fun show(from: String, words: String, data: Map<String, String>) {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) return
        val manager = NotificationManagerCompat.from(context)
        if (!manager.areNotificationsEnabled()) return
        if (Build.VERSION.SDK_INT >= 26) {
            val channel = NotificationChannel(CHANNEL, context.getString(R.string.notices_messages), NotificationManager.IMPORTANCE_HIGH)
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        }
        val ids = Bundle().apply { data.forEach { (key, value) -> putString(key, value) } }
        val open = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            .putExtra(EXTRA, ids)
        val where = data.values.joinToString("/").hashCode()
        val tap = PendingIntent.getActivity(context, where, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val shown = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle(from)
            .setContentText(words.ifEmpty { context.getString(R.string.notice_no_words) })
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setSilent(quiet.now())
            .setContentIntent(tap)
            .build()
        try {
            manager.notify(where, shown)
        } catch (_: SecurityException) {
            // Allowed a moment ago and taken back since: nothing is shown.
        }
    }

    companion object {
        private const val CHANNEL = "bridge_messages"
        const val EXTRA = "bridge.notice"

        /** The ids of a tapped notice, as the core reads them. */
        fun ids(intent: Intent?): Map<String, String>? {
            val bundle = intent?.getBundleExtra(EXTRA) ?: return null
            return bundle.keySet().associateWith { bundle.getString(it).orEmpty() }
        }
    }
}
