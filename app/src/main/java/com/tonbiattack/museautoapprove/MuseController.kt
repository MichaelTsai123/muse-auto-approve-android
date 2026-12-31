package com.tonbiattack.museautoapprove

import android.content.Context
import android.content.Intent
import android.content.MutableContextWrapper
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebStorage
import android.webkit.WebView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import com.tonbiattack.museautoapprove.core.Hosts
import com.tonbiattack.museautoapprove.data.ActionRule
import com.tonbiattack.museautoapprove.data.AppSettings
import com.tonbiattack.museautoapprove.data.ApprovalKind
import com.tonbiattack.museautoapprove.data.ApprovalLog
import com.tonbiattack.museautoapprove.data.ChatRule
import com.tonbiattack.museautoapprove.data.HandledStore
import com.tonbiattack.museautoapprove.data.HistoryRepository
import com.tonbiattack.museautoapprove.data.LogResult
import com.tonbiattack.museautoapprove.data.SettingsRepository
import com.tonbiattack.museautoapprove.data.SiteRule
import com.tonbiattack.museautoapprove.engine.ApprovalCard
import com.tonbiattack.museautoapprove.engine.ApprovalEngine
import com.tonbiattack.museautoapprove.engine.CardParser
import com.tonbiattack.museautoapprove.engine.Patterns
import com.tonbiattack.museautoapprove.engine.PendingApproval
import com.tonbiattack.museautoapprove.monitor.MonitoringState
import com.tonbiattack.museautoapprove.monitor.BackgroundMonitorService
import com.tonbiattack.museautoapprove.notify.MuseTileService
import com.tonbiattack.museautoapprove.notify.PendingNotifier
import com.tonbiattack.museautoapprove.web.MuseChromeClient
import com.tonbiattack.museautoapprove.web.MuseUrlPolicy
import com.tonbiattack.museautoapprove.web.MuseWebViewClient
import com.tonbiattack.museautoapprove.web.MuseWebViewFactory
import com.tonbiattack.museautoapprove.web.ReviewEvidence
import com.tonbiattack.museautoapprove.web.WebAppBridge
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/**
 * 画面とロジックの橋渡し。WebView の生成、カード評価のスレッド管理、設定の保存、
 * 通知の更新をまとめて持つ。画面（Compose）はここの Flow とメソッドだけを使う。
 */
class MuseController(context: Context) {

    private val appContext = context.applicationContext

    val settingsRepo = SettingsRepository(appContext)
    val historyRepo = HistoryRepository(appContext)

    val settings: StateFlow<AppSettings> = settingsRepo.settings
    val history: StateFlow<List<ApprovalLog>> = historyRepo.entries
    val pending = MutableStateFlow<List<PendingApproval>>(emptyList())
    val loading = MutableStateFlow(true)
    val progress = MutableStateFlow(0)
    val pageError = MutableStateFlow(false)
    val messages = MutableSharedFlow<Int>(extraBufferCapacity = 8)

    /** いま WebView が動いているか。画面消灯・バックグラウンドでは止まる。 */
    val monitoring = MutableStateFlow(MonitoringState.BACKGROUND)

    /** Runtime opt-in only; never restored from backup or started on boot. */
    val backgroundActive = MutableStateFlow(false)

    /**
     * 監視が中断されたまま復帰したか。復帰後の最初の走査が届くと false に戻る。
     * 「止まっていた」ことを黙って隠さないための表示用。
     */
    val monitoringInterrupted = MutableStateFlow(false)

    /**
     * 直近の走査の状態。診断用の数値だけで、カード本文・チャット名・URL は保持しない
     * （Issue #15）。「検出されない」ときに、スクリプトが動いているのか・カードが
     * 見えているのかを切り分けるために使う。
     */
    val diagnostics = MutableStateFlow(ScanDiagnostics())

    /** 言語設定が変わったときに Activity を作り直すためのフック。 */
    var onLanguageChanged: (() -> Unit)? = null

    /** ファイル選択を開くためのフック。Compose 側で ActivityResultLauncher を登録する。 */
    var requestFileChooser: (() -> Unit)? = null

    private val handledStore = HandledStore(appContext)
    private val engine = ApprovalEngine(
        initialHandled = handledStore.load(System.currentTimeMillis()),
        onHandledChanged = handledStore::save,
    )
    private val worker = Executors.newSingleThreadExecutor { runnable -> Thread(runnable, "muse-approval") }
    private val json = Json { ignoreUnknownKeys = true }
    private val notifier = PendingNotifier(appContext)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var remindersSent = 0
    private val reminderRunnable = Runnable { sendReminder() }

    /** 同じタスクの同じ結果を短時間に何度も通知しないための記録。 */
    private val notifiedTasks = HashMap<String, Long>()

    @Volatile
    private var webView: WebView? = null

    @Volatile
    private var trustedPage = false

    private var script: String? = null
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private var browserHost: FrameLayout? = null
    private var browserContext: MutableContextWrapper? = null
    @Volatile private var closed = false
    @Volatile private var generation = 0L
    @Volatile private var foreground = false
    // A visible multi-window Activity may not be resumed/focused. The existing
    // compact floating-window scanner must continue when the Activity remains visible.
    @Volatile private var activityVisible = false
    @Volatile private var screenOn = true
    private var interruptedAt = 0L
    private var notifiedCount = 0
    private var notifiedUrl = ""

    /** WebView ができる前に共有・通知から渡された URL。生成時に開く。 */
    private var pendingOpenUrl: String? = null

    init {
        notifier.ensureChannel()
        // クイック設定タイルや設定のインポートなど、このインスタンス以外からの変更にも追従する。
        scope.launch {
            settings.drop(1).collect { changed -> applyExternalSettings(changed) }
        }
    }

    private fun applyExternalSettings(value: AppSettings) {
        invalidateCommands()
        if (!value.enabled || value.emergencyStopped) {
            engine.clearPending()
            pending.value = emptyList()
        }
        pushConfig()
        requestScan()
        refreshMonitoring()
        updateNotification()
        MuseTileService.requestRefresh(appContext)
    }

    /** AndroidView owns a holder, never the service-owned WebView itself. */
    fun createBrowserHost(hostContext: Context): FrameLayout {
        val host = FrameLayout(hostContext)
        browserHost = host
        if (webView == null) createWebView()
        syncBrowserHost()
        return host
    }

    fun releaseBrowserHost() {
        browserHost = null
        syncBrowserHost()
        fileCallback?.onReceiveValue(null)
        fileCallback = null
    }

    private fun syncBrowserHost() {
        val view = webView ?: return
        val host = browserHost
        if (host != null && (!backgroundActive.value || (activityVisible && screenOn))) {
            if (view.parent !== host) {
                (view.parent as? ViewGroup)?.removeView(view)
                browserContext?.baseContext = host.context
                host.addView(view, FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
            }
            return
        }
        // Detached service view still needs geometry to perform DOM visibility checks.
        val width = view.width.takeIf { it > 0 } ?: appContext.resources.displayMetrics.widthPixels
        val height = view.height.takeIf { it > 0 } ?: appContext.resources.displayMetrics.heightPixels
        (view.parent as? ViewGroup)?.removeView(view)
        browserContext?.baseContext = appContext
        view.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(height, View.MeasureSpec.EXACTLY),
        )
        view.layout(0, 0, width, height)
    }

    private fun createWebView(): WebView {
        val wrapper = MutableContextWrapper(appContext)
        browserContext = wrapper
        val view = MuseWebViewFactory.create(wrapper)
        view.addJavascriptInterface(
            WebAppBridge(
                isTrustedPage = { trustedPage },
                cardsSink = ::onCardsJson,
                chatsSink = ::onChatsJson,
                clickResultSink = ::onClickResult,
                tasksSink = ::onTasksJson,
                diagnosticsSink = ::onDiagnosticsJson,
            ),
            BRIDGE_NAME,
        )
        view.webViewClient = MuseWebViewClient(
            onBlockedNavigation = ::openExternally,
            onPageStarted = { trusted ->
                invalidateCommands()
                trustedPage = trusted
                if (trusted) onPageStarted()
            },
            onPageFinished = { trusted ->
                loading.value = false
                // ログイン中継のページには承認スクリプトを注入しない。
                if (trusted) inject()
            },
            onPageError = {
                pageError.value = true
                loading.value = false
            },
            onRenderProcessGone = {
                invalidateCommands()
                trustedPage = false
                diagnostics.value = diagnostics.value.copy(lastError = "renderer-gone", lastReportAt = 0)
                pageError.value = true
                loading.value = false
            },
        )
        view.webChromeClient = MuseChromeClient(
            onProgress = { value ->
                progress.value = value
                if (value >= 100) loading.value = false
            },
            onFileChooser = { callback ->
                if (foreground && screenOn && requestFileChooser != null) {
                    fileCallback = callback
                    requestFileChooser?.invoke()
                } else {
                    callback.onReceiveValue(null)
                }
            },
            onBlockedWindow = { messages.tryEmit(R.string.window_blocked) },
        )
        view.setDownloadListener { _, _, _, _, _ -> messages.tryEmit(R.string.download_blocked) }
        webView = view
        val shared = pendingOpenUrl
        pendingOpenUrl = null
        view.loadUrl(shared ?: MuseUrlPolicy.HOME_URL)
        return view
    }

    // ---------------------------------------------------------------- 画面操作

    fun goBack() {
        val view = webView ?: return
        if (view.canGoBack()) view.goBack()
    }

    fun canGoBack(): Boolean = webView?.canGoBack() == true

    fun goForward() {
        val view = webView ?: return
        if (view.canGoForward()) view.goForward()
    }

    fun reload() {
        pageError.value = false
        loading.value = true
        webView?.reload()
    }

    fun goHome() {
        pageError.value = false
        webView?.loadUrl(MuseUrlPolicy.HOME_URL)
    }

    /**
     * サインアウト。WebView の Cookie とサイトデータをすべて消してホームへ戻る。
     * 設定・信頼ルール・履歴は消さない。承認ロジックには触れない。
     */
    fun signOut() {
        setBackgroundActive(false)
        BackgroundMonitorService.stop(appContext)
        invalidateCommands()
        trustedPage = false
        engine.clearPending()
        pending.value = emptyList()
        val view = webView
        view?.stopLoading()
        WebStorage.getInstance().deleteAllData()
        CookieManager.getInstance().removeAllCookies {
            CookieManager.getInstance().flush()
            mainHandler.post {
                if (closed || webView !== view) return@post
                view?.clearCache(true)
                view?.clearHistory()
                view?.clearFormData()
                pageError.value = false
                loading.value = true
                view?.loadUrl(MuseUrlPolicy.HOME_URL)
            }
        }
    }

    fun setForeground(value: Boolean) {
        if (foreground == value) return
        foreground = value
        // Keep focused-window behavior for file selection and notifications.
        if (value) resumeMonitoring()
        updateNotification()
    }

    fun setActivityVisible(value: Boolean) {
        if (activityVisible == value) return
        activityVisible = value
        if (!value && !backgroundActive.value) {
            invalidateCommands()
            pauseMonitoring()
        }
        syncBrowserHost()
        refreshMonitoring()
        pushConfig()
        if (value && screenOn) resumeMonitoring()
    }

    /**
     * Muse の URL を開く。共有メニューや通知から渡された URL は、信頼済みの
     * Muse オリジンのときだけ読み込む。WebView がまだ無ければ、生成時に開く。
     * 開けない（Muse の URL でない）ときは false。
     */
    fun openMuseUrl(url: String): Boolean {
        if (!MuseUrlPolicy.isTrusted(url)) return false
        val view = webView
        if (view == null) {
            pendingOpenUrl = url
            return true
        }
        pageError.value = false
        view.loadUrl(url)
        return true
    }

    /** 画面の点灯・消灯。消灯中は WebView の走査が止まるので、状態表示に反映する。 */
    fun setScreenOn(value: Boolean) {
        if (screenOn == value) return
        screenOn = value
        if (!value && !backgroundActive.value) invalidateCommands()
        syncBrowserHost()
        pushConfig()
        if (value) {
            if (activityVisible) resumeMonitoring()
        } else if (!backgroundActive.value) {
            pauseMonitoring()
        }
        refreshMonitoring()
        updateNotification()
    }

    private fun pauseMonitoring() {
        if (!monitoring.value.isMonitoring) return
        if (interruptedAt == 0L) interruptedAt = System.currentTimeMillis()
    }

    /** 「中断していました」バナーを閉じる。 */
    fun dismissMonitoringInterrupted() {
        monitoringInterrupted.value = false
    }

    /** 戻ってきたら走査をやり直し、止まっていた間の承認状態を取り直す。 */
    private fun resumeMonitoring() {
        val since = interruptedAt
        interruptedAt = 0L
        // 一瞬のアプリ切替でバナーを出さない。数秒以上止まっていたときだけ知らせる。
        if (since > 0L && System.currentTimeMillis() - since >= MIN_INTERRUPT_MS) {
            monitoringInterrupted.value = true
        }
        if (webView == null) return
        pageError.value = false
        requestScan()
    }

    private fun refreshMonitoring() {
        monitoring.value = MonitoringState.of(
            foreground = activityVisible,
            screenOn = screenOn,
            emergencyStopped = settings.value.emergencyStopped,
            backgroundService = backgroundActive.value,
        )
    }

    fun canStartBackgroundMonitoring(): Boolean {
        val current = settings.value
        return !closed && current.enabled && current.riskAccepted && !current.emergencyStopped &&
            webView?.let { trustedPage && MuseUrlPolicy.isTrusted(it.url) } == true && !pageError.value
    }

    fun setBackgroundActive(value: Boolean) {
        if (backgroundActive.value == value) return
        backgroundActive.value = value
        invalidateCommands()
        if (value) diagnostics.value = diagnostics.value.copy(lastReportAt = 0)
        if (!value && (!activityVisible || !screenOn)) pauseMonitoring()
        syncBrowserHost()
        refreshMonitoring()
        pushConfig()
        if (value) requestScan()
    }

    /** A native main-looper heartbeat, independent of throttled page timers. */
    fun backgroundTick() {
        if (!backgroundActive.value || !canStartBackgroundMonitoring()) return
        val view = webView ?: return
        if (!trustedPage || !MuseUrlPolicy.isTrusted(view.url)) return
        if (!foreground || !screenOn) {
            view.onResume()
            view.resumeTimers()
            requestScan()
        }
    }

    private fun canDispatch(): Boolean =
        !closed && trustedPage && !pageError.value && (activityVisible && screenOn ||
            backgroundActive.value && settings.value.enabled && settings.value.riskAccepted && !settings.value.emergencyStopped)

    private fun invalidateCommands() {
        generation++
        val view = webView ?: return
        if (trustedPage && MuseUrlPolicy.isTrusted(view.url)) {
            runCatching {
                view.evaluateJavascript("window.__MAA_ANDROID_RUNTIME__ && window.__MAA_ANDROID_RUNTIME__.cancelCommands()", null)
            }
        }
    }

    fun onFileChosen(uri: Uri?) {
        val callback = fileCallback ?: return
        fileCallback = null
        callback.onReceiveValue(if (uri == null) null else arrayOf(uri))
    }

    fun shutdown() {
        closed = true
        invalidateCommands()
        scope.cancel()
        mainHandler.removeCallbacksAndMessages(null)
        worker.shutdownNow()
        notifier.cancel()
        val view = webView
        webView = null
        if (view != null) {
            (view.parent as? ViewGroup)?.removeView(view)
            view.removeJavascriptInterface(BRIDGE_NAME)
            view.stopLoading()
            view.destroy()
        }
    }

    // ---------------------------------------------------------------- 設定

    fun update(transform: (AppSettings) -> AppSettings) {
        val before = settings.value
        val after = settingsRepo.update(transform)
        invalidateCommands()
        if (!after.enabled || after.emergencyStopped) {
            engine.clearPending()
            pending.value = emptyList()
        }
        pushConfig()
        requestScan()
        refreshMonitoring()
        updateNotification()
        MuseTileService.requestRefresh(appContext)
        if (before.language != after.language) onLanguageChanged?.invoke()
    }

    fun resetSettings() {
        val before = settings.value
        val after = settingsRepo.reset()
        invalidateCommands()
        engine.reset()
        engine.clearHandled()
        pending.value = emptyList()
        pushConfig()
        requestScan()
        refreshMonitoring()
        updateNotification()
        MuseTileService.requestRefresh(appContext)
        if (before.language != after.language) onLanguageChanged?.invoke()
    }

    fun clearHistory() {
        historyRepo.clear()
    }

    /** 設定のバックアップ（JSON 文字列）。 */
    fun exportSettings(): String = settingsRepo.exportJson()

    /** 設定の復元。形式が違う・読めないときは false で、今の設定は変えない。 */
    fun importSettings(text: String): Boolean {
        val imported = settingsRepo.importJson(text) ?: return false
        invalidateCommands()
        engine.clearPending()
        pending.value = emptyList()
        pushConfig()
        requestScan()
        refreshMonitoring()
        updateNotification()
        MuseTileService.requestRefresh(appContext)
        if (imported.language != settings.value.language) onLanguageChanged?.invoke()
        return true
    }

    fun allowOnce(item: PendingApproval) {
        Log.d(TAG, "allowOnce key=${item.key}")
        engine.allowOnce(item.key)
        requestScan()
    }

    /** サイトを信頼する。同じホストのルールがあれば有効化して統合する。 */
    fun trustSite(host: String, includeSubdomains: Boolean, chat: String? = null) {
        val normalized = Hosts.normalize(host)
        if (normalized.isEmpty()) return
        update { current ->
            val existing = current.trustedSites.firstOrNull { Hosts.bare(it.host) == Hosts.bare(normalized) }
            if (existing == null) {
                current.copy(
                    trustedSites = current.trustedSites + SiteRule(
                        host = normalized,
                        includeSubdomains = includeSubdomains,
                        chats = if (chat.isNullOrBlank()) emptyList() else listOf(chat),
                    ),
                )
            } else {
                current.copy(
                    trustedSites = current.trustedSites.map { rule ->
                        if (rule.id != existing.id) {
                            rule
                        } else {
                            rule.copy(
                                enabled = true,
                                includeSubdomains = rule.includeSubdomains || includeSubdomains,
                                chats = when {
                                    chat.isNullOrBlank() -> emptyList()
                                    rule.chats.isEmpty() -> listOf(chat)
                                    chat in rule.chats -> rule.chats
                                    else -> rule.chats + chat
                                },
                            )
                        }
                    },
                )
            }
        }
    }

    /** 手動承認待ちの1件を、同じ種類の操作として信頼する。 */
    fun trustAction(item: PendingApproval) {
        val isUpload = item.kind == ApprovalKind.UPLOAD
        val title = if (isUpload) "" else item.action.ifEmpty { item.title }
        val policy = if (isUpload) CardParser.UPLOAD_POLICY else item.policy
        val site = item.site
        if (title.isEmpty() && policy.isEmpty()) return
        update { current ->
            val exists = current.trustedActions.any { rule ->
                rule.site == site &&
                    ((policy.isNotEmpty() && rule.policy == policy) || (title.isNotEmpty() && rule.title == title))
            }
            if (exists) {
                current
            } else {
                current.copy(
                    trustedActions = current.trustedActions + ActionRule(
                        title = title,
                        policy = policy,
                        site = site,
                        chats = if (item.chat.isEmpty()) emptyList() else listOf(item.chat),
                    ),
                )
            }
        }
    }

    fun trustChat(name: String) {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return
        update { current ->
            if (current.trustedChats.any { it.name == trimmed }) {
                current
            } else {
                current.copy(trustedChats = current.trustedChats + ChatRule(name = trimmed))
            }
        }
    }

    // ---------------------------------------------------------------- WebView 連携

    private fun onPageStarted() {
        trustedPage = true
        pageError.value = false
        loading.value = true
        progress.value = 0
        engine.reset()
        pending.value = emptyList()
        updateNotification()
    }

    private fun inject() {
        val view = webView ?: return
        val existing = script
        val code = existing ?: loadScript().also { script = it }
        val configure = configureCall()
        val scan = scanCall()
        evaluateOnMain(view) {
            it.evaluateJavascript(code, null)
            it.evaluateJavascript(configure, null)
            it.evaluateJavascript(scan, null)
        }
    }

    private fun loadScript(): String =
        appContext.assets.open(SCRIPT_ASSET).bufferedReader().use { it.readText() }

    private fun pushConfig() {
        val view = webView ?: return
        val call = configureCall()
        evaluateOnMain(view) { it.evaluateJavascript(call, null) }
    }

    /** 診断画面の「再スキャン」から呼ぶ。 */
    fun requestScanNow() {
        requestScan()
    }

    fun captureReviewEvidence(onResult: (String?) -> Unit) {
        val view = webView
        if (view == null || !trustedPage) {
            onResult(null)
            return
        }
        view.evaluateJavascript(
            "(function (rt) { return rt && rt.captureDiagnostics ? rt.captureDiagnostics() : null; })" +
                "(window.__MAA_ANDROID_RUNTIME__)",
        ) { raw ->
            onResult(if (trustedPage && webView === view) ReviewEvidence.decode(raw) else null)
        }
    }

    private fun requestScan() {
        val view = webView ?: return
        val call = scanCall()
        evaluateOnMain(view) { it.evaluateJavascript(call, null) }
    }

    /** View.post() queues work until attachment; this session also owns a detached view. */
    private fun evaluateOnMain(view: WebView, action: (WebView) -> Unit) {
        mainHandler.post {
            if (!closed && webView === view && trustedPage && MuseUrlPolicy.isTrusted(view.url)) {
                action(view)
            }
        }
    }

    private fun configureCall(): String {
        val current = settings.value
        val config = buildJsonObject {
            put("enabled", current.enabled && !current.emergencyStopped)
            // Keep in-page chat navigation and delayed commands stopped when
            // neither the visible activity nor explicitly started service owns scanning.
            put("nativeMonitoring", canDispatch())
            // 展開クリックも乾跑・緊急停止では止めるため、JS 側にも渡す。
            put("dryRun", current.dryRun)
            put("emergencyStopped", current.emergencyStopped)
            put("openBackground", current.openBackground)
            put("autoSwitchChat", current.autoSwitchChat)
            putJsonObject("patterns") {
                put("always", Patterns.ALWAYS.pattern)
                put("once", Patterns.ONCE.pattern)
                put("deny", Patterns.DENY.pattern)
                put("context", Patterns.CONTEXT.pattern)
            }
        }
        return "window.__MAA_ANDROID_RUNTIME__ && window.__MAA_ANDROID_RUNTIME__.configure($config)"
    }

    private fun scanCall(): String =
        "window.__MAA_ANDROID_RUNTIME__ && window.__MAA_ANDROID_RUNTIME__.scan(true)"

    private fun onCardsJson(payload: String) {
        if (closed || !canDispatch()) return
        val cards = runCatching { json.decodeFromString<List<RawCard>>(payload) }.fold(
            onSuccess = { raw -> raw.map { it.toCard() } },
            onFailure = { error ->
                Log.w(TAG, "card payload rejected", error)
                diagnostics.value = diagnostics.value.copy(
                    lastError = "invalid-payload",
                    lastReportAt = System.currentTimeMillis(),
                )
                return
            },
        )
        Log.d(TAG, "cards=${cards.size} enabled=${settings.value.enabled}")
        val epoch = generation
        val now = System.currentTimeMillis()
        diagnostics.value = diagnostics.value.copy(
            lastReportAt = now,
            reports = diagnostics.value.reports + 1,
            cards = cards.size,
            previews = cards.count { it.preview },
            lastError = null,
        )
        try {
            worker.execute {
                if (!canDispatch() || generation != epoch) return@execute
                val snapshot = settings.value
                val outcome = engine.evaluate(cards, snapshot)
                mainHandler.post {
                    if (closed) return@post
                    if (outcome.logs.isNotEmpty()) historyRepo.addAll(outcome.logs)
                    if (!canDispatch() || generation != epoch || settings.value != snapshot) {
                        outcome.clicks.forEach { command -> onClickResult(command.clickId, "blocked") }
                        return@post
                    }
                    pending.value = outcome.pending
                    diagnostics.value = diagnostics.value.copy(pending = outcome.pending.size)
                    dispatch(outcome, epoch, snapshot)
                    updateNotification()
                }
            }
        } catch (_: RejectedExecutionException) {
            // A queued WebView callback raced with explicit session shutdown.
        }
    }

    private fun onChatsJson(payload: String) {
        val names = runCatching { json.decodeFromString<List<String>>(payload) }.getOrNull() ?: return
        val cleaned = names.map { it.trim().take(120) }.filter { it.isNotEmpty() }.distinct().take(50)
        if (cleaned.isEmpty()) return
        val current = settingsRepo.settings.value
        val merged = (cleaned + current.observedChats).distinct().take(50)
        if (merged != current.observedChats) {
            settingsRepo.update { it.copy(observedChats = merged) }
        }
    }

    /**
     * タスクの完了・失敗の通知。検出はページ側の react-query キャッシュに依存するため、
     * 見つからないときは何も届かない（誤検知しないことを優先）。
     */
    private fun onTasksJson(payload: String) {
        val events = runCatching { json.decodeFromString<List<TaskEvent>>(payload) }.getOrNull() ?: return
        val snapshot = settings.value
        val now = System.currentTimeMillis()
        events.forEach { event ->
            val completed = event.status == "completed"
            val enabled = if (completed) snapshot.notifyCompleted else snapshot.notifyFailed
            if (!enabled) return@forEach
            val key = "${event.id}|${event.status}"
            val last = notifiedTasks[key] ?: 0L
            if (now - last < TASK_NOTIFY_DEDUPE_MS) return@forEach
            notifiedTasks[key] = now
            Log.d(TAG, "task ${event.status} chat=${event.chat}")
            notifier.notifyTask(event.chat, completed, key)
        }
        if (notifiedTasks.size > 50) {
            val cutoff = now - TASK_NOTIFY_DEDUPE_MS
            notifiedTasks.entries.removeAll { it.value < cutoff }
        }
    }

    private fun onDiagnosticsJson(payload: String) {
        val diag = runCatching { json.decodeFromString<RawDiagnostics>(payload) }.getOrNull() ?: return
        diagnostics.value = diagnostics.value.copy(
            expandClicks = diag.expandClicks.coerceIn(0, 100_000),
            lastExpandRejected = diag.expandRejected.takeIf { it in EXPAND_REJECTED_CATEGORIES },
        )
    }

    private fun onClickResult(clickId: String, kind: String) {
        if (kind == "expand-clicked" || kind.startsWith("expand-rejected:")) {
            diagnostics.value = diagnostics.value.copy(
                lastExpandResult = kind.removePrefix("expand-").take(40),
            )
            return
        }
        // settle で確実に押されなかった分は、試行回数と「今回だけ許可」を戻す。
        engine.onClickResult(clickId, kind)
        historyRepo.update(clickId) { entry ->
            when (kind) {
                "always", "once" -> entry.copy(result = LogResult.ALLOWED, selected = kind)
                "gone" -> entry.copy(result = LogResult.HANDLED)
                else -> entry.copy(result = LogResult.FAILED)
            }
        }
    }

    private fun dispatch(outcome: ApprovalEngine.Outcome, epoch: Long, snapshot: AppSettings) {
        if (outcome.clicks.isEmpty() && outcome.expandToken == null) return
        val view = webView ?: return
        val actions = buildJsonArray {
            outcome.clicks.forEach { command ->
                addJsonObject {
                    put("t", command.token)
                    put("a", "approve")
                    put("p", command.preferAlways)
                    put("c", command.clickId)
                }
            }
            outcome.expandToken?.let { token ->
                addJsonObject {
                    put("t", token)
                    put("a", "expand")
                    put("p", false)
                    put("c", "expand-$token")
                }
            }
        }
        val call = "window.__MAA_ANDROID_RUNTIME__ && window.__MAA_ANDROID_RUNTIME__.applyCommands($actions)"
        if (webView === view && trustedPage && MuseUrlPolicy.isTrusted(view.url) &&
            canDispatch() && generation == epoch && settings.value == snapshot && !snapshot.emergencyStopped) {
            view.evaluateJavascript(call, null)
        } else {
            outcome.clicks.forEach { command -> onClickResult(command.clickId, "blocked") }
        }
    }

    private fun updateNotification() {
        val current = settings.value
        if (!current.notifyPending || foreground) {
            mainHandler.removeCallbacks(reminderRunnable)
            remindersSent = 0
            if (notifiedCount != 0 || !current.notifyPending) {
                notifier.cancel()
                notifiedCount = 0
                notifiedUrl = ""
            }
            return
        }
        val count = pending.value.size
        if (count == 0) {
            mainHandler.removeCallbacks(reminderRunnable)
            remindersSent = 0
        }
        val chatUrl = pending.value.firstOrNull { it.pageUrl.isNotEmpty() }?.pageUrl.orEmpty()
        if (count != notifiedCount || chatUrl != notifiedUrl) {
            // 新しい承認が増えたら、催促の回数は振り出しに戻す。
            if (count != notifiedCount) remindersSent = 0
            notifiedCount = count
            notifiedUrl = chatUrl
            notifier.update(count, chatUrl.ifEmpty { null })
        }
        scheduleReminder(count)
    }

    /**
     * 承認待ちを 3 分おきに最大 3 回まで知らせ直す。通知を見落としても、
     * 気づかないまま数時間放置されるのを減らすためのもの。
     */
    private fun scheduleReminder(count: Int) {
        mainHandler.removeCallbacks(reminderRunnable)
        val current = settings.value
        if (count <= 0 || foreground) return
        if (!current.notifyPending || !current.remindRepeatedly) return
        if (remindersSent >= MAX_REMINDERS) return
        mainHandler.postDelayed(reminderRunnable, REMINDER_INTERVAL_MS)
    }

    private fun sendReminder() {
        val current = settings.value
        val count = pending.value.size
        if (count <= 0 || foreground || !current.notifyPending || !current.remindRepeatedly) {
            remindersSent = 0
            return
        }
        if (remindersSent >= MAX_REMINDERS) return
        remindersSent += 1
        val url = pending.value.firstOrNull { it.pageUrl.isNotEmpty() }?.pageUrl.orEmpty()
        notifier.update(count, url.ifEmpty { null }, alert = true)
        scheduleReminder(count)
    }

    private fun openExternally(url: String) {
        if (!foreground || !screenOn) return
        if (!MuseUrlPolicy.isExternalHttp(url)) {
            messages.tryEmit(R.string.blocked_link)
            return
        }
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val opened = runCatching { appContext.startActivity(intent) }.isSuccess
        messages.tryEmit(if (opened) R.string.external_opened else R.string.blocked_link)
    }

    private companion object {
        const val TAG = "MAA"
        const val BRIDGE_NAME = "MuseApprove"
        const val SCRIPT_ASSET = "muse_approval.js"

        /** 同じタスクの同じ結果をこの時間内に二度通知しない。 */
        const val TASK_NOTIFY_DEDUPE_MS = 30 * 60_000L

        /** これ未満の中断はバナーで知らせない（一瞬のアプリ切替で騒がない）。 */
        const val MIN_INTERRUPT_MS = 3_000L

        /** 承認待ちの再通知の間隔と回数。 */
        const val REMINDER_INTERVAL_MS = 3 * 60_000L
        const val MAX_REMINDERS = 3
    }
}

@Serializable
private data class TaskEvent(
    val id: String = "",
    val chat: String = "",
    val status: String = "",
    val at: Long = 0,
)

@Serializable
private data class RawCard(
    val t: Int = 0,
    val text: String = "",
    val heading: String = "",
    val policy: String = "",
    val site: String = "",
    val approvalId: String = "",
    val surface: String = "",
    val preview: Boolean = false,
    val hasAlways: Boolean = false,
    val hasOnce: Boolean = false,
    val u: String = "",
) {
    fun toCard(): ApprovalCard = ApprovalCard(
        token = t,
        text = text.take(4000),
        heading = heading.take(200),
        policy = policy.take(200),
        site = site.take(200),
        approvalId = approvalId.take(200),
        surface = surface.take(40),
        preview = preview,
        hasAlways = hasAlways,
        hasOnce = hasOnce,
        pageUrl = u.take(500),
    )
}

/** 直近の走査の状態（数値のみ）。 */
data class ScanDiagnostics(
    val lastReportAt: Long = 0L,
    val reports: Int = 0,
    val cards: Int = 0,
    val previews: Int = 0,
    val pending: Int = 0,
    val expandClicks: Int = 0,
    val lastExpandResult: String? = null,
    val lastExpandRejected: String? = null,
    val lastError: String? = null,
)

@Serializable
private data class RawDiagnostics(
    val expandClicks: Int = 0,
    val expandRejected: String = "",
)

private val EXPAND_REJECTED_CATEGORIES = setOf("gated", "not-preview", "revalidate")
