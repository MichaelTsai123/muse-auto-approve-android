package com.tonbiattack.museautoapprove.monitor

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.widget.Toast
import androidx.core.content.ContextCompat
import com.tonbiattack.museautoapprove.MainActivity
import com.tonbiattack.museautoapprove.MuseController
import com.tonbiattack.museautoapprove.R
import com.tonbiattack.museautoapprove.i18n.LocaleHelper

/**
 * Explicitly started from the visible settings screen; no boot receiver,
 * silent restart, wake lock, accessibility actions or overlay. WebView JS is
 * best-effort in the background — service lifetime alone does not prove scans.
 */
class BackgroundMonitorService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private var session: MuseController? = null
    private var active = false

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(LocaleHelper.wrap(newBase))
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            finishMonitoring()
            return START_NOT_STICKY
        }
        if (intent?.action != ACTION_START || !notificationAvailable(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (active) return START_NOT_STICKY

        // Must promote promptly even before loading/dispatching any WebView work.
        val notification = notification(false)
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (_: RuntimeException) {
            stopSelf()
            return START_NOT_STICKY
        }

        val controller = MonitoringSession.acquireService(this)
        if (controller == null || !controller.canStartBackgroundMonitoring()) {
            Toast.makeText(this, R.string.background_start_failed, Toast.LENGTH_LONG).show()
            finishMonitoring()
            return START_NOT_STICKY
        }
        session = controller
        active = true
        handler.post(tick)
        return START_NOT_STICKY
    }

    private val tick = object : Runnable {
        @SuppressLint("MissingPermission") // notificationAvailable() checked on every tick.
        override fun run() {
            val controller = session ?: return
            if (!active || !controller.backgroundActive.value || !controller.canStartBackgroundMonitoring() || !notificationAvailable(this@BackgroundMonitorService)) {
                finishMonitoring()
                return
            }
            val ok = runCatching {
                controller.setScreenOn(getSystemService(PowerManager::class.java)?.isInteractive == true)
                controller.backgroundTick()
                val recent = System.currentTimeMillis() - controller.diagnostics.value.lastReportAt
                getSystemService(NotificationManager::class.java)?.notify(
                    NOTIFICATION_ID, notification(recent in 0..SCAN_STALE_MS))
            }.isSuccess
            if (!ok) {
                finishMonitoring()
                return
            }
            handler.postDelayed(this, TICK_MS)
        }
    }

    private fun notification(fresh: Boolean): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, BackgroundMonitorService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_approve)
            .setContentTitle(getString(R.string.background_notification_title))
            .setContentText(getString(if (fresh) R.string.background_notification_fresh else R.string.background_notification_waiting))
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .addAction(Notification.Action.Builder(null, getString(R.string.background_stop), stop).build())
            .build()
    }

    private fun finishMonitoring() {
        active = false
        handler.removeCallbacksAndMessages(null)
        MonitoringSession.releaseService(this)
        session = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        active = false
        handler.removeCallbacksAndMessages(null)
        MonitoringSession.releaseService(this)
        session = null
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL = "muse_background_monitor"
        private const val NOTIFICATION_ID = 7314
        private const val ACTION_START = "com.tonbiattack.museautoapprove.background.START"
        private const val ACTION_STOP = "com.tonbiattack.museautoapprove.background.STOP"
        private const val TICK_MS = 5_000L
        private const val SCAN_STALE_MS = 20_000L

        private fun notificationAvailable(context: Context): Boolean {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return false
            manager.createNotificationChannel(NotificationChannel(
                CHANNEL, context.getString(R.string.background_notification_title),
                NotificationManager.IMPORTANCE_LOW
            ))
            return manager.areNotificationsEnabled() &&
                manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
        }

        /** Caller must be a visible Activity with a signed-in app-owned WebView. */
        fun start(context: Context): Boolean {
            if (!notificationAvailable(context)) return false
            return runCatching {
                ContextCompat.startForegroundService(context, Intent(context, BackgroundMonitorService::class.java).setAction(ACTION_START))
            }.isSuccess
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, BackgroundMonitorService::class.java))
        }
    }
}
