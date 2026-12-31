package com.tonbiattack.museautoapprove.accessibility

import android.accessibilityservice.AccessibilityService
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.tonbiattack.museautoapprove.data.AppSettings
import com.tonbiattack.museautoapprove.data.SettingsRepository
import com.tonbiattack.museautoapprove.notify.OfficialNotifier
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * 公式 Muse アプリ（com.facebook.aura）の画面を読み取り、承認待ちらしい表示を
 * 見つけたときだけ通知する。許可・拒否ボタンは押さない。
 *
 * 読み取り対象は accessibility-service の packageNames で公式アプリに限定している。
 * 本アプリが小窓で前面にある間も公式アプリ側のカードを見落とさないよう、
 * 前面ウィンドウだけでなく全ウィンドウから公式アプリの root だけを読む
 * （他アプリのウィンドウは packageName の確認以外触らない）。
 * 画面の文言は判定にだけ使い、保存・送信しない。
 */
class MuseAccessibilityService : AccessibilityService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val handler = Handler(Looper.getMainLooper())
    private lateinit var settingsRepository: SettingsRepository
    private lateinit var notifier: OfficialNotifier
    private var settings = AppSettings()
    private var lastNotifiedAt = 0L
    private var cancelPending = false
    private var lastScanAt = 0L
    private var scanPending = false

    private val cancelNotification = Runnable {
        cancelPending = false
        notifier.cancel()
    }

    private val delayedScan = Runnable {
        scanPending = false
        scanNow()
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        settingsRepository = SettingsRepository(this)
        notifier = OfficialNotifier(this).also { it.ensureChannel() }
        scope.launch {
            settingsRepository.settings.collect { current ->
                settings = current
                if (!current.officialDetectionEnabled || current.emergencyStopped) {
                    // 予約済みの遅延走査も止める。残すと停用後に走査と通知が復活する。
                    handler.removeCallbacks(delayedScan)
                    scanPending = false
                    handler.removeCallbacks(cancelNotification)
                    cancelPending = false
                    notifier.cancel()
                } else {
                    // 有効化直後や接続直後はイベントが来る前でも一度見る。
                    scan()
                }
            }
        }
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        if (!settings.officialDetectionEnabled || settings.emergencyStopped) return
        if (event.packageName?.toString() != OfficialApprovalDetector.OFFICIAL_PACKAGE) return
        when (event.eventType) {
            AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED,
            AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED,
            -> scan()
            else -> Unit
        }
    }

    /** イベントが連続しても全ウィンドウ走査を連打しないよう、最小間隔で合流させる。 */
    private fun scan() {
        if (!settings.officialDetectionEnabled || settings.emergencyStopped) return
        val wait = lastScanAt + MIN_SCAN_INTERVAL_MS - SystemClock.elapsedRealtime()
        if (wait <= 0) {
            scanNow()
        } else if (!scanPending) {
            scanPending = true
            handler.postDelayed(delayedScan, wait)
        }
    }

    private fun scanNow() {
        // 遅延実行の間に設定が切られた場合に備え、実行直前にもう一度確認する。
        if (!settings.officialDetectionEnabled || settings.emergencyStopped) return
        lastScanAt = SystemClock.elapsedRealtime()
        val detected = detectInOfficialWindows()
        if (detected) {
            handler.removeCallbacks(cancelNotification)
            cancelPending = false
            val now = SystemClock.elapsedRealtime()
            if (now - lastNotifiedAt >= NOTIFY_INTERVAL_MS) {
                lastNotifiedAt = now
                notifier.notifyPending()
            }
        } else {
            scheduleCancel()
        }
    }

    /**
     * 全ウィンドウのうち公式アプリの root だけを読み取る。本アプリの小窓や IME が
     * 前面にあっても、背景の公式アプリに出た承認カードを検出できる。
     * 他アプリのウィンドウは packageName を見るだけで中身は読まない。
     */
    private fun detectInOfficialWindows(): Boolean {
        val windowList = try {
            windows
        } catch (e: Exception) {
            null
        }
        if (windowList.isNullOrEmpty()) {
            // ウィンドウ一覧が取れない端末では従来どおり前面ウィンドウだけ見る。
            return detectInActiveWindow()
        }
        var detected = false
        var sawOfficialRoot = false
        for (window in windowList) {
            try {
                if (detected) continue
                val root = try {
                    window.root
                } catch (e: Exception) {
                    null
                } ?: continue
                try {
                    if (root.packageName?.toString() != OfficialApprovalDetector.OFFICIAL_PACKAGE) continue
                    sawOfficialRoot = true
                    detected = OfficialApprovalDetector.detect(
                        OfficialApprovalDetector.OFFICIAL_PACKAGE,
                        collectNodes(root),
                    ).detected
                } finally {
                    @Suppress("DEPRECATION")
                    root.recycle()
                }
            } finally {
                @Suppress("DEPRECATION")
                window.recycle()
            }
        }
        // 一覧は取れても公式アプリの root が無い端末（小窓実装の差など）では、
        // 前面ウィンドウへフォールバックする。公式 root を読めた場合はしない。
        if (!detected && !sawOfficialRoot) return detectInActiveWindow()
        return detected
    }

    private fun detectInActiveWindow(): Boolean {
        val root = rootInActiveWindow ?: return false
        return try {
            root.packageName?.toString() == OfficialApprovalDetector.OFFICIAL_PACKAGE &&
                OfficialApprovalDetector.detect(
                    OfficialApprovalDetector.OFFICIAL_PACKAGE,
                    collectNodes(root),
                ).detected
        } finally {
            @Suppress("DEPRECATION")
            root.recycle()
        }
    }

    private fun scheduleCancel() {
        if (cancelPending) return
        cancelPending = true
        handler.postDelayed(cancelNotification, CANCEL_DELAY_MS)
    }

    private fun collectNodes(root: AccessibilityNodeInfo): List<OfficialNode> {
        val nodes = ArrayList<OfficialNode>(64)
        visit(root, 0, ancestorClickable = false, out = nodes)
        return nodes
    }

    private fun visit(
        node: AccessibilityNodeInfo,
        depth: Int,
        ancestorClickable: Boolean,
        out: MutableList<OfficialNode>,
    ) {
        if (depth > MAX_DEPTH || out.size >= MAX_NODES) return

        val password = node.isPassword
        val text = if (password) {
            ""
        } else {
            buildString {
                node.text?.toString()?.take(MAX_TEXT_LENGTH)?.let(::append)
                if (isEmpty()) {
                    node.contentDescription?.toString()?.take(MAX_TEXT_LENGTH)?.let(::append)
                }
            }
        }
        val clickable = ancestorClickable || node.isClickable
        out += OfficialNode(
            text = text,
            clickable = clickable,
            editable = node.isEditable,
            password = password,
        )

        for (index in 0 until node.childCount) {
            // 上限に達したら getChild の跨プロセス呼び出し自体を止める。
            if (out.size >= MAX_NODES) break
            val child = node.getChild(index) ?: continue
            try {
                visit(child, depth + 1, clickable, out)
            } finally {
                @Suppress("DEPRECATION")
                child.recycle()
            }
        }
    }

    override fun onInterrupt() = Unit

    override fun onDestroy() {
        handler.removeCallbacks(cancelNotification)
        handler.removeCallbacks(delayedScan)
        scope.cancel()
        super.onDestroy()
    }

    private companion object {
        const val MIN_SCAN_INTERVAL_MS = 500L
        const val NOTIFY_INTERVAL_MS = 20_000L
        const val CANCEL_DELAY_MS = 4_000L
        const val MAX_DEPTH = 40
        const val MAX_NODES = 300
        const val MAX_TEXT_LENGTH = 500
    }
}
