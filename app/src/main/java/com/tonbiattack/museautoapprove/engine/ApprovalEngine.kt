package com.tonbiattack.museautoapprove.engine

import com.tonbiattack.museautoapprove.data.AppSettings
import com.tonbiattack.museautoapprove.data.ApprovalKind
import com.tonbiattack.museautoapprove.data.ApprovalLog
import com.tonbiattack.museautoapprove.data.LogResult
import java.util.UUID

/**
 * カード一覧を評価し、押してよいカードを決める。状態（直近のクリック、待機中の承認、
 * 「今回だけ」の指定）を持つので、呼び出し側は1つのインスタンスを使い回す。
 *
 * 暴走を防ぐため、1回の評価で押すのは最大1枚。加えて最小間隔・毎分の上限・
 * 同じ承認に対する再試行回数に制限をかける。
 */
class ApprovalEngine(
    private val clock: () -> Long = System::currentTimeMillis,
    initialHandled: Map<String, Long> = emptyMap(),
    private val onHandledChanged: (Map<String, Long>) -> Unit = {},
) {

    data class ClickCommand(val token: Int, val preferAlways: Boolean, val clickId: String)

    data class Outcome(
        val clicks: List<ClickCommand> = emptyList(),
        val expandToken: Int? = null,
        val pending: List<PendingApproval> = emptyList(),
        val logs: List<ApprovalLog> = emptyList(),
    )

    private val handledIds = HashMap<String, Long>()
    private val handledKeys = HashMap<String, Long>()

    /** プロセス再生成時に復元した記録。押した直後と同じ扱いにせず、長めに抑止する。 */
    private val restoredIds = HashSet<String>()
    private val restoredKeys = HashSet<String>()
    private val clickCounts = HashMap<String, Int>()
    private val recentClicks = ArrayList<Long>()
    private val waiting = LinkedHashMap<String, PendingApproval>()
    private val allowOnceKeys = HashSet<String>()
    private val plannedLogs = HashSet<String>()
    private var lastClickAt = 0L

    /** プレビュー展開専用の間隔。承認クリックの間隔とは別に数える。 */
    private var lastExpandAt = 0L

    /** preview ごとの展開試行。開けないカードが後続を塞がないよう上限と退避を持つ。 */
    private data class ExpandAttempt(val count: Int, val nextAt: Long)

    private val expandAttempts = HashMap<String, ExpandAttempt>()

    /** 送信済みクリックの記録。settle で確実に押されなかった場合に巻き戻すため。 */
    private data class SentClick(
        val key: String,
        val countKey: String,
        val approvalId: String,
        val once: Boolean,
        val sentAt: Long,
    )

    private val sentClicks = HashMap<String, SentClick>()

    init {
        // プロセスが再生成されても、直前に押した承認を再度押さないようにする。
        handledIds.putAll(initialHandled)
        handledKeys.putAll(initialHandled)
        restoredIds.addAll(initialHandled.keys)
        restoredKeys.addAll(initialHandled.keys)
    }

    /** 手動承認待ちの1件に「今回だけ許可」を付ける。次の評価でクリック対象になる。 */
    fun allowOnce(key: String) {
        synchronized(this) { allowOnceKeys.add(key) }
    }

    /**
     * JS 側の結果報告。kind="blocked" は settle 中でクリックが確実に実行されて
     * いない場合だけ送られるので、そのとき限り試行回数・処理済み記録・
     * 「今回だけ許可」を戻し、次の走査で再試行できるようにする。
     * それ以外の失敗はクリック済みの可能性があるため何も戻さない
     * （二重クリックの方が、再試行が遅れるより危険なため）。
     */
    fun onClickResult(clickId: String, kind: String) {
        synchronized(this) {
            val sent = sentClicks.remove(clickId) ?: return
            if (kind != "blocked") return
            val attempts = clickCounts[sent.countKey] ?: 0
            if (attempts <= 1) clickCounts.remove(sent.countKey) else clickCounts[sent.countKey] = attempts - 1
            if (handledKeys[sent.key] == sent.sentAt) {
                handledKeys.remove(sent.key)
            }
            if (sent.approvalId.isNotEmpty() && handledIds[sent.approvalId] == sent.sentAt) {
                handledIds.remove(sent.approvalId)
            }
            onHandledChanged(handledIds + handledKeys)
            if (sent.once) allowOnceKeys.add(sent.key)
            recentClicks.remove(sent.sentAt)
        }
    }

    /** 設定を切ったときや画面遷移時に、待機中の一覧だけ捨てる。 */
    fun clearPending() {
        synchronized(this) { waiting.clear() }
    }

    /** ページ遷移時など、文脈が変わったら状態を捨てる。押した記録だけは残す（二重承認の防止）。 */
    fun reset() {
        synchronized(this) {
            clickCounts.clear()
            recentClicks.clear()
            waiting.clear()
            allowOnceKeys.clear()
            plannedLogs.clear()
            expandAttempts.clear()
            sentClicks.clear()
            lastClickAt = 0L
            lastExpandAt = 0L
        }
    }

    /** 設定を初期化したときなど、押した記録も含めて消す。 */
    fun clearHandled() {
        synchronized(this) {
            handledIds.clear()
            handledKeys.clear()
            onHandledChanged(emptyMap())
        }
    }

    fun evaluate(cards: List<ApprovalCard>, settings: AppSettings, now: Long = clock()): Outcome {
        return synchronized(this) {
            // 自動承認がオフでも走査は続ける。押しはしないが、承認待ちと履歴には残して
            // 「何が起きているか」を確認できるようにする。
            recentClicks.removeAll { now - it >= WINDOW_MS }
            var budget = MAX_CLICKS_PER_WINDOW - recentClicks.size
            var canClick = now - lastClickAt >= MIN_CLICK_INTERVAL_MS
            val clicks = ArrayList<ClickCommand>()
            val logs = ArrayList<ApprovalLog>()
            var expandToken: Int? = null
            val nextWaiting = LinkedHashMap<String, PendingApproval>()
            val seen = HashSet<String>()
            val seenExpandKeys = HashSet<String>()

            for (card in cards) {
                val parsed = CardParser.parse(card.text, card.heading, card.policy, card.site)
                val key = parsed.key
                seen.add(key)
                if (recentlyHandled(card, key, now)) continue

                val once = allowOnceKeys.contains(key)
                if (card.preview) {
                    // 畳まれた承認行は、開いて中身を読むまで政策判定の材料が揃わない
                    // （チャット名・policy は展開後の本体にしか無いことがある）。
                    // 展開は承認ではないので、判定が Manual でも・解析が UNKNOWN でも、
                    // 明確な承認 surface から来た preview は開く。開いた結果は次の走査で
                    // 本体として現れ、そこで通常の核准規則にかかる。
                    // 展開同士は承認クリックとは別の最小間隔で抑える。乾跑では
                    // ページをクリックしない約束なので展開もしない。
                    // 開けない preview は回数上限と退避で諦め、後ろのカードを
                    // 塞がない（このカードを飛ばして次を評価する）。
                    val expandKey = card.approvalId.ifEmpty { key }
                    seenExpandKeys.add(expandKey)
                    val expandable = settings.openBackground && !settings.emergencyStopped &&
                        !settings.dryRun && (settings.enabled || once)
                    if (expandable) {
                        val attempt = expandAttempts[expandKey]
                        val exhausted = attempt != null &&
                            (attempt.count >= MAX_EXPAND_ATTEMPTS || now < attempt.nextAt)
                        if (!exhausted && expandToken == null &&
                            now - lastExpandAt >= MIN_CLICK_INTERVAL_MS
                        ) {
                            expandToken = card.token
                            lastExpandAt = now
                            val count = (attempt?.count ?: 0) + 1
                            expandAttempts[expandKey] = ExpandAttempt(
                                count = count,
                                nextAt = now + EXPAND_BACKOFF_MS * count,
                            )
                        }
                        continue
                    }
                    // 展開しない設定では従来どおり待機一覧に残す（下の判定へ進む）。
                }
                if (parsed.kind == ApprovalKind.UNKNOWN && parsed.title.isEmpty() && parsed.policy.isEmpty()) continue
                val decision = when {
                    settings.emergencyStopped -> PolicyDecision.Manual(PolicyReason.EMERGENCY)
                    !settings.enabled && !once -> PolicyDecision.Manual(PolicyReason.DISABLED)
                    else -> ApprovalPolicy.decide(parsed, settings, once)
                }
                when (decision) {
                    is PolicyDecision.Auto -> {
                        // preview は展開専用。展開しない設定でも許可ボタン代わりには押さない。
                        if (card.preview) continue
                        val countKey = card.approvalId.ifEmpty { key }
                        val attempts = clickCounts[countKey] ?: 0
                        if (settings.dryRun) {
                            // 押さずに「押す予定だった」だけ残す。処理済みにはしないので、
                            // ドライランを切れば同じ承認をそのまま承認できる。
                            if (plannedLogs.add(countKey)) {
                                logs += ApprovalLog(
                                    id = UUID.randomUUID().toString(),
                                    ts = now,
                                    label = parsed.label,
                                    host = parsed.host,
                                    chat = parsed.chat,
                                    title = parsed.title,
                                    action = parsed.action,
                                    site = parsed.site,
                                    kind = parsed.kind,
                                    result = LogResult.PLANNED,
                                    selected = if (once) "once" else "",
                                )
                            }
                            canClick = false
                            continue
                        }
                        if (attempts >= MAX_CLICKS_PER_APPROVAL) {
                            nextWaiting[key] = pendingOf(parsed, card, PolicyReason.RETRY_EXHAUSTED, waiting[key], now)
                            if (!waiting.containsKey(key)) {
                                logs += log(parsed, LogResult.BLOCKED, now)
                            }
                            continue
                        }
                        if (!canClick || budget <= 0) {
                            nextWaiting[key] = pendingOf(parsed, card, PolicyReason.RATE_LIMITED, waiting[key], now)
                            continue
                        }

                        val logId = UUID.randomUUID().toString()
                        clicks += ClickCommand(card.token, settings.preferAlways && !once, logId)
                        logs += ApprovalLog(
                            id = logId,
                            ts = now,
                            label = parsed.label,
                            host = parsed.host,
                            chat = parsed.chat,
                            title = parsed.title,
                            action = parsed.action,
                            site = parsed.site,
                            kind = parsed.kind,
                            result = LogResult.ALLOWED,
                            selected = if (once) "once" else "",
                        )
                        if (once) allowOnceKeys.remove(key)
                        sentClicks[logId] = SentClick(key, countKey, card.approvalId, once, now)
                        recordHandled(card, key, now)
                        clickCounts[countKey] = attempts + 1
                        recentClicks.add(now)
                        lastClickAt = now
                        budget -= 1
                        canClick = false
                    }

                    is PolicyDecision.Manual -> {
                        val previous = waiting[key]
                        nextWaiting[key] = pendingOf(parsed, card, decision.reason, previous, now)
                        if (previous == null) {
                            val blocked = decision.reason == PolicyReason.PURCHASE || decision.reason == PolicyReason.DESTRUCTIVE
                            logs += log(parsed, if (blocked) LogResult.BLOCKED else LogResult.WAITING, now)
                        }
                    }
                }
            }

            for ((key, item) in waiting) {
                if (seen.contains(key)) continue
                logs += ApprovalLog(
                    ts = now,
                    label = item.label,
                    host = item.host,
                    chat = item.chat,
                    title = item.title,
                    action = item.action,
                    site = item.site,
                    kind = item.kind,
                    result = LogResult.HANDLED,
                )
            }

            // 消えた preview の展開試行は捨てる（同じ承認が再び出たら最初から数える）。
            expandAttempts.keys.retainAll(seenExpandKeys)
            waiting.clear()
            waiting.putAll(nextWaiting)
            Outcome(
                clicks = clicks,
                expandToken = expandToken,
                pending = waiting.values.toList(),
                logs = logs,
            )
        }
    }

    private fun recentlyHandled(card: ApprovalCard, key: String, now: Long): Boolean {
        if (card.approvalId.isNotEmpty()) {
            val at = handledIds[card.approvalId] ?: return false
            val window = if (card.approvalId in restoredIds) RESTORED_TTL_MS else RETRY_AFTER_MS
            return now - at < window
        }
        val at = handledKeys[key] ?: return false
        val window = if (key in restoredKeys) RESTORED_TTL_MS else RETRY_AFTER_MS
        return now - at < window
    }

    private fun recordHandled(card: ApprovalCard, key: String, now: Long) {
        if (card.approvalId.isNotEmpty()) {
            handledIds[card.approvalId] = now
            restoredIds.remove(card.approvalId)
        }
        handledKeys[key] = now
        restoredKeys.remove(key)
        onHandledChanged(handledIds + handledKeys)
    }

    private fun pendingOf(
        parsed: ParsedCard,
        card: ApprovalCard,
        reason: PolicyReason,
        previous: PendingApproval?,
        now: Long,
    ): PendingApproval = PendingApproval(
        key = parsed.key,
        label = parsed.label,
        host = parsed.host,
        chat = parsed.chat,
        title = parsed.title,
        action = parsed.action,
        policy = parsed.policy,
        site = parsed.site,
        kind = parsed.kind,
        reason = reason,
        firstSeenAt = previous?.firstSeenAt ?: now,
        lastSeenAt = now,
        token = card.token,
        approvalId = card.approvalId,
        pageUrl = card.pageUrl,
    )

    private fun log(parsed: ParsedCard, result: LogResult, now: Long): ApprovalLog = ApprovalLog(
        ts = now,
        label = parsed.label,
        host = parsed.host,
        chat = parsed.chat,
        title = parsed.title,
        action = parsed.action,
        site = parsed.site,
        kind = parsed.kind,
        result = result,
    )

    companion object {
        const val WINDOW_MS = 60_000L
        const val MAX_CLICKS_PER_WINDOW = 12
        const val MIN_CLICK_INTERVAL_MS = 700L
        const val MAX_CLICKS_PER_APPROVAL = 3
        const val RETRY_AFTER_MS = 5_000L
        const val MAX_EXPAND_ATTEMPTS = 3
        const val EXPAND_BACKOFF_MS = 5_000L

        /** 再起動をまたいで復元した記録を抑止する時間。HandledStore の保存期間と揃える。 */
        const val RESTORED_TTL_MS = 10 * 60_000L
    }
}
