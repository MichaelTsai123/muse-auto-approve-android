package com.tonbiattack.museautoapprove.accessibility

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 公式Museアプリの承認カード検出の回帰テスト。
 *
 * ここで許可系と拒否系が揃ったときだけ検出する。実際のクリックは行わないが、
 * 誤検知で通知が増えすぎないよう、認証画面と片側だけのカードは除外する。
 */
class OfficialApprovalDetectorTest {

    private fun detect(vararg nodes: OfficialNode, pkg: String = OfficialApprovalDetector.OFFICIAL_PACKAGE) =
        OfficialApprovalDetector.detect(pkg, nodes.toList())

    @Test
    fun japanese_approval_card_is_detected() {
        val result = detect(
            OfficialNode("Muse がこの操作の承認を求めています"),
            OfficialNode("一度だけ許可", clickable = true),
            OfficialNode("常に許可", clickable = true),
            OfficialNode("許可しない", clickable = true),
        )
        assertTrue(result.detected)
        assertTrue(result.allowOnce)
        assertTrue(result.allowAlways)
        assertTrue(result.deny)
    }

    @Test
    fun english_approval_card_is_detected() {
        val result = detect(
            OfficialNode("Muse needs approval to open this site"),
            OfficialNode("Allow once", clickable = true),
            OfficialNode("Allow always", clickable = true),
            OfficialNode("Don't allow", clickable = true),
        )
        assertTrue(result.detected)
    }

    @Test
    fun generic_allow_needs_approval_context() {
        assertTrue(
            detect(
                OfficialNode("Approval required"),
                OfficialNode("Allow", clickable = true),
                OfficialNode("Deny", clickable = true),
            ).detected,
        )
        assertFalse(
            detect(
                OfficialNode("Some settings"),
                OfficialNode("Allow", clickable = true),
                OfficialNode("Deny", clickable = true),
            ).detected,
        )
    }

    @Test
    fun traditional_chinese_approval_card_is_detected() {
        val result = detect(
            OfficialNode("需要批准"),
            OfficialNode("允許阿芙在你的 GitHub 帳號執行這項操作"),
            OfficialNode("允許", clickable = true),
            OfficialNode("拒絕", clickable = true),
        )
        assertTrue(result.detected)
        assertTrue(result.allow)
        assertTrue(result.deny)
    }

    @Test
    fun traditional_chinese_once_and_always_labels_are_detected() {
        val result = detect(
            OfficialNode("只允許一次", clickable = true),
            OfficialNode("一律允許", clickable = true),
            OfficialNode("拒絕", clickable = true),
        )
        assertTrue(result.detected)
        assertTrue(result.allowOnce)
        assertTrue(result.allowAlways)
    }

    @Test
    fun traditional_chinese_login_screen_is_ignored() {
        val result = detect(
            OfficialNode("登入"),
            OfficialNode("電子郵件", editable = true),
            OfficialNode("密碼", editable = true),
            OfficialNode("允許", clickable = true),
            OfficialNode("拒絕", clickable = true),
        )
        assertFalse(result.detected)
    }

    @Test
    fun traditional_chinese_deny_label_is_not_treated_as_allow() {
        val result = detect(
            OfficialNode("需要批准"),
            OfficialNode("不允許", clickable = true),
        )
        assertFalse(result.allow)
        assertFalse(result.detected)
    }

    @Test
    fun other_packages_are_ignored() {
        val result = detect(
            OfficialNode("一度だけ許可", clickable = true),
            OfficialNode("常に許可", clickable = true),
            OfficialNode("許可しない", clickable = true),
            pkg = "com.example.other",
        )
        assertFalse(result.detected)
    }

    @Test
    fun password_screen_is_ignored() {
        val result = detect(
            OfficialNode("ログイン"),
            OfficialNode("", editable = true, password = true),
            OfficialNode("許可する", clickable = true),
            OfficialNode("許可しない", clickable = true),
        )
        assertFalse(result.detected)
    }

    @Test
    fun one_sided_card_is_not_detected() {
        val result = detect(
            OfficialNode("Muse needs approval"),
            OfficialNode("Allow once", clickable = true),
            OfficialNode("Allow always", clickable = true),
        )
        assertFalse(result.detected)
    }

    @Test
    fun deny_label_is_not_treated_as_allow() {
        val result = detect(
            OfficialNode("Approval required"),
            OfficialNode("Don't allow", clickable = true),
        )
        assertFalse(result.allow)
        assertFalse(result.detected)
    }

    @Test
    fun short_japanese_allow_label_is_detected() {
        val result = detect(
            OfficialNode("承認が必要です"),
            OfficialNode("許可", clickable = true),
            OfficialNode("許可しない", clickable = true),
        )
        assertTrue(result.allow)
        assertTrue(result.detected)
    }

    @Test
    fun non_clickable_labels_are_not_buttons() {
        val result = detect(
            OfficialNode("Muse needs approval"),
            OfficialNode("Allow once"),
            OfficialNode("Allow always"),
            OfficialNode("Don't allow"),
        )
        assertFalse(result.detected)
    }

    @Test
    fun allow_once_with_deny_is_detected_without_allow_always() {
        val result = detect(
            OfficialNode("需要批准"),
            OfficialNode("只允許一次", clickable = true),
            OfficialNode("拒絕", clickable = true),
        )
        assertTrue(result.detected)
        assertTrue(result.allowOnce)
    }

    @Test
    fun distant_labels_do_not_combine_into_a_fake_card() {
        val filler = (1..40).map { OfficialNode("聊天內容 $it") }
        val result = detect(
            OfficialNode("允許", clickable = true),
            *filler.toTypedArray(),
            OfficialNode("權限"),
            OfficialNode("拒絕", clickable = true),
        )
        assertFalse(result.detected)
    }

    @Test
    fun chat_mentioning_login_does_not_hide_a_real_card() {
        val result = detect(
            OfficialNode("剛才登入時密碼好像打錯了"),
            OfficialNode("需要批准"),
            OfficialNode("允許", clickable = true),
            OfficialNode("拒絕", clickable = true),
        )
        assertTrue(result.detected)
    }
}
