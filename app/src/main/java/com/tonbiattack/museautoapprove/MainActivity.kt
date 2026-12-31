package com.tonbiattack.museautoapprove

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.core.content.ContextCompat
import com.tonbiattack.museautoapprove.i18n.LocaleHelper
import com.tonbiattack.museautoapprove.monitor.MonitoringSession
import com.tonbiattack.museautoapprove.notify.PendingNotifier
import com.tonbiattack.museautoapprove.ui.MuseApp
import com.tonbiattack.museautoapprove.ui.MuseTheme
import com.tonbiattack.museautoapprove.web.MuseUrlPolicy

class MainActivity : ComponentActivity() {

    private lateinit var controller: MuseController
    private val uiOwner = Any()

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            when (intent.action) {
                Intent.ACTION_SCREEN_OFF -> if (MonitoringSession.ownsUi(uiOwner)) controller.setScreenOn(false)
                Intent.ACTION_SCREEN_ON -> if (MonitoringSession.ownsUi(uiOwner)) controller.setScreenOn(true)
            }
        }
    }

    override fun attachBaseContext(newBase: Context) {
        super.attachBaseContext(LocaleHelper.wrap(newBase))
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        controller = MonitoringSession.acquireUi(applicationContext, uiOwner)
        controller.onLanguageChanged = { recreate() }

        // 消灯すると WebView の走査が止まる。止まったことを画面に出すため、点灯状態を追う。
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_SCREEN_ON)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            ContextCompat.registerReceiver(
                this,
                screenReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
        }

        setContent {
            MuseTheme {
                MuseApp(controller = controller, onExit = { finish() })
            }
        }

        openFromIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        openFromIntent(intent)
    }

    /**
     * 通知に添えられたチャット URL、または他アプリの共有メニューから渡された
     * Muse の URL を開く。信頼済みオリジン以外は無視する。
     */
    private fun openFromIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.action == Intent.ACTION_SEND) {
            val text = intent.getStringExtra(Intent.EXTRA_TEXT)
            // 画面回転などで同じ Intent が再利用されても二度開かないように消す。
            intent.removeExtra(Intent.EXTRA_TEXT)
            val url = firstMuseUrl(text) ?: return
            controller.openMuseUrl(url)
            return
        }
        val url = intent.getStringExtra(PendingNotifier.EXTRA_OPEN_URL) ?: return
        intent.removeExtra(PendingNotifier.EXTRA_OPEN_URL)
        controller.openMuseUrl(url)
    }

    private fun firstMuseUrl(text: String?): String? {
        if (text.isNullOrBlank()) return null
        return URL_RE.findAll(text)
            .map { it.value.trimEnd(')', ']', '>', '.', ',', '。', '、', '"', '\'') }
            .firstOrNull { MuseUrlPolicy.isTrusted(it) }
    }

    override fun onStart() {
        super.onStart()
        if (MonitoringSession.ownsUi(uiOwner)) controller.setActivityVisible(true)
    }

    override fun onStop() {
        if (MonitoringSession.ownsUi(uiOwner)) controller.setActivityVisible(false)
        super.onStop()
    }

    override fun onResume() {
        super.onResume()
        if (MonitoringSession.ownsUi(uiOwner)) {
            controller.setScreenOn(getSystemService(android.os.PowerManager::class.java)?.isInteractive == true)
            controller.setForeground(true)
        }
    }

    override fun onPause() {
        if (MonitoringSession.ownsUi(uiOwner)) controller.setForeground(false)
        super.onPause()
    }

    override fun onDestroy() {
        runCatching { unregisterReceiver(screenReceiver) }
        MonitoringSession.releaseUi(uiOwner)
        super.onDestroy()
    }

    private companion object {
        val URL_RE = Regex("""https://[^\s<>"']+""", RegexOption.IGNORE_CASE)
    }
}
