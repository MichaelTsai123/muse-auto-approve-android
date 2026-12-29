package com.tonbiattack.museautoapprove.accessibility

import java.util.Locale

/**
 * AccessibilityService が集めた画面上のノード。本文そのものは保存しない。
 *
 * @param text 表示テキストまたは contentDescription
 * @param clickable 自身または祖先がクリック可能か
 * @param editable 入力欄か
 * @param password パスワード欄か（この場合 [text] は空）
 */
data class OfficialNode(
    val text: String,
    val clickable: Boolean = false,
    val editable: Boolean = false,
    val password: Boolean = false,
)

/** 検出結果。文言そのものは保持せず、どの種類のボタンが見つかったかだけを持つ。 */
data class OfficialDetection(
    val detected: Boolean = false,
    val allowOnce: Boolean = false,
    val allowAlways: Boolean = false,
    val allow: Boolean = false,
    val deny: Boolean = false,
)

/**
 * 公式 Muse アプリの承認カードを、画面上のラベルだけから控えめに判定する。
 *
 * ここでは「検出」だけを行い、クリックは一切しない。誤検知を避けるため、
 * 許可系と拒否系のボタンが同時に、かつクリック可能な状態で見えていることを必須にする。
 * ログイン・認証画面、パスワード欄がある画面は対象外。
 */
object OfficialApprovalDetector {

    const val OFFICIAL_PACKAGE = "com.facebook.aura"

    private val ALLOW_ONCE = listOf(
        "一度だけ許可", "allow once", "allow once only",
        "只允許一次", "允許一次", "允許本次", "允許此次",
        "只允许一次", "允许一次", "允许本次", "允许此次",
    )
    private val ALLOW_ALWAYS = listOf(
        "常に許可", "allow always", "always allow",
        "一律允許", "永久允許", "總是允許", "始終允許", "永遠允許",
        "一律允许", "永久允许", "总是允许", "始终允许",
    )
    private val ALLOW = listOf("許可する", "承認する")
    private val ALLOW_EXACT = setOf("許可", "承認", "allow", "approve", "允許", "允许", "核准", "批准")
    private val DENY = listOf(
        "許可しない", "承認しない", "don't allow", "do not allow", "deny", "reject", "拒否",
        "拒絕", "拒绝", "不允許", "不允许", "封鎖", "阻擋",
    )
    private val APPROVAL_CONTEXT = listOf(
        "承認", "approval", "permission", "許可",
        "核准", "批准", "需要批准", "需要核准", "權限", "請求", "允許",
    )
    private val AUTH_CONTEXT = listOf(
        "ログイン", "sign in", "sign-in", "log in", "login",
        "パスワード", "password", "メールアドレス",
        "認証コード", "verification code",
        "登入", "密碼", "驗證碼", "電子郵件",
    )

    /** 許可と拒否のボタンが同じカード内とみなせる、走査順での最大距離。 */
    private const val PAIR_WINDOW = 16

    fun detect(packageName: String, nodes: List<OfficialNode>): OfficialDetection {
        if (packageName != OFFICIAL_PACKAGE) return OfficialDetection()

        // パスワード欄がある画面は認証画面とみなす。承認カードと取り違えない。
        if (nodes.any { it.password }) return OfficialDetection()

        // ログイン除外は入力欄・フォームに結び付ける。チャット本文が「登入」や
        // 「密碼」に触れただけで画面全体を除外すると、本物のカードを見落とす。
        val hasEditable = nodes.any { it.editable }
        val hasAuthText = nodes.any { node ->
            val text = normalize(node.text)
            text.isNotEmpty() && AUTH_CONTEXT.any(text::contains)
        }
        if (hasEditable && hasAuthText) return OfficialDetection()

        // 画面全体から文言を集めて組み合わせると、離れた場所の「允許」「拒絕」
        // 「權限」が偽のカードになる。実際のボタン同士が走査順で近くにある
        // 組だけをカードとみなす。
        data class Button(val index: Int, val text: String)

        val buttons = nodes.mapIndexedNotNull { index, node ->
            if (!node.clickable) return@mapIndexedNotNull null
            normalize(node.text).takeIf(String::isNotEmpty)?.let { Button(index, it) }
        }
        val allowOnceAt = buttons.filter { it.text.matchesAny(ALLOW_ONCE) }.map { it.index }
        val allowAlwaysAt = buttons.filter { it.text.matchesAny(ALLOW_ALWAYS) }.map { it.index }
        val allowAt = buttons
            .filter { it.text in ALLOW_EXACT || it.text.matchesAny(ALLOW) }
            .map { it.index }
        val denyAt = buttons.filter { it.text.matchesAny(DENY) }.map { it.index }

        fun near(a: List<Int>, b: List<Int>): Boolean =
            a.any { x -> b.any { y -> kotlin.math.abs(x - y) <= PAIR_WINDOW } }

        fun contextNear(index: Int): Boolean = nodes.withIndex().any { (i, node) ->
            !node.clickable && kotlin.math.abs(i - index) <= PAIR_WINDOW &&
                normalize(node.text).matchesAny(APPROVAL_CONTEXT)
        }

        val detected =
            near(allowOnceAt, denyAt) ||
                near(allowAlwaysAt, denyAt) ||
                allowAt.any { allowIndex ->
                    denyAt.any { kotlin.math.abs(it - allowIndex) <= PAIR_WINDOW } &&
                        contextNear(allowIndex)
                }

        return OfficialDetection(
            detected = detected,
            allowOnce = allowOnceAt.isNotEmpty(),
            allowAlways = allowAlwaysAt.isNotEmpty(),
            allow = allowAt.isNotEmpty(),
            deny = denyAt.isNotEmpty(),
        )
    }

    private fun String.matchesAny(terms: List<String>): Boolean = terms.any(::contains)

    private fun normalize(value: String): String =
        value.replace('\u00A0', ' ')
            .replace(Regex("\\s+"), " ")
            .trim()
            .lowercase(Locale.ROOT)
}
