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

    fun detect(packageName: String, nodes: List<OfficialNode>): OfficialDetection {
        if (packageName != OFFICIAL_PACKAGE) return OfficialDetection()

        // パスワード欄がある画面は認証画面とみなす。承認カードと取り違えない。
        if (nodes.any { it.password }) return OfficialDetection()

        val texts = nodes.mapNotNull { normalize(it.text).takeIf(String::isNotEmpty) }
        if (texts.any { text -> AUTH_CONTEXT.any(text::contains) }) return OfficialDetection()

        val clickableTexts = nodes
            .asSequence()
            .filter { it.clickable }
            .map { normalize(it.text) }
            .filter { it.isNotEmpty() }
            .toList()
        val nonClickableTexts = nodes
            .asSequence()
            .filterNot { it.clickable }
            .map { normalize(it.text) }
            .filter { it.isNotEmpty() }
            .toList()

        val allowOnce = clickableTexts.any { it.matchesAny(ALLOW_ONCE) }
        val allowAlways = clickableTexts.any { it.matchesAny(ALLOW_ALWAYS) }
        val allow = clickableTexts.any { it in ALLOW_EXACT || it.matchesAny(ALLOW) }
        val deny = clickableTexts.any { it.matchesAny(DENY) }
        val hasApprovalContext = nonClickableTexts.any { it.matchesAny(APPROVAL_CONTEXT) }

        val detected = deny && (
            (allowOnce && allowAlways) ||
                (allow && hasApprovalContext)
            )

        return OfficialDetection(
            detected = detected,
            allowOnce = allowOnce,
            allowAlways = allowAlways,
            allow = allow,
            deny = deny,
        )
    }

    private fun String.matchesAny(terms: List<String>): Boolean = terms.any(::contains)

    private fun normalize(value: String): String =
        value.replace('\u00A0', ' ')
            .replace(Regex("\\s+"), " ")
            .trim()
            .lowercase(Locale.ROOT)
}
