package com.tonbiattack.museautoapprove.web

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** The diagnostic export only accepts measurements and fixed structural labels. */
internal object ReviewEvidence {
    private val json = Json { ignoreUnknownKeys = true; prettyPrint = true }
    private val tags = setOf(
        "button", "a", "div", "span", "section", "p", "article", "label", "input",
        "textarea", "svg", "main", "form", "body", "other",
    )
    private val roles = setOf(
        "button", "link", "group", "region", "status", "dialog", "alert", "textbox", "none", "other",
    )

    fun decode(raw: String?): String? {
        if (raw == null || raw.length > 32_000) return null
        val sample = runCatching { json.decodeFromString<Snapshot>(raw) }.getOrNull() ?: return null
        if (sample.matches.size > 6 ||
            listOf(sample.scanMs, sample.collectMs, sample.switchMs).any { it.size !in setOf(0, 3) }
        ) return null
        val sanitized = sample.copy(
            expandRejected = sample.expandRejected.takeIf { it in setOf("gated", "not-preview", "revalidate") } ?: "",
            matches = sample.matches.map { match ->
                match.copy(
                    kind = match.kind.takeIf { it == "title" || it == "action" } ?: "other",
                    ancestors = match.ancestors.take(6).map(::sanitize),
                    controls = match.controls.take(5).map(::sanitize),
                )
            },
        )
        return json.encodeToString(sanitized)
    }

    private fun sanitize(shape: Shape): Shape = shape.copy(
        tag = shape.tag.takeIf(tags::contains) ?: "other",
        role = shape.role.takeIf(roles::contains) ?: "other",
        expanded = shape.expanded.takeIf { it == "true" || it == "false" } ?: "none",
    )

    @Serializable
    private data class Snapshot(
        val viewportWidth: Int,
        val pageHidden: Boolean,
        val windowMs: Int,
        val scans: Int,
        val visibleScans: Int,
        val hiddenScans: Int,
        val lastScanAgoMs: Long,
        val reports: Int,
        val expandClicks: Int,
        val expandRejected: String,
        val scanMs: List<Double>,
        val collectMs: List<Double>,
        val switchMs: List<Double>,
        val queryClient: Boolean,
        val pendingApprovals: Int,
        val pendingWithChatId: Int,
        val pendingWithUniqueRow: Int,
        val visited: Int,
        val limitReached: Boolean,
        val matches: List<Match>,
    )

    @Serializable
    private data class Match(
        val kind: String,
        val y: Int,
        val height: Int,
        val ancestors: List<Shape>,
        val controls: List<Shape>,
    )

    @Serializable
    private data class Shape(
        val tag: String,
        val role: String,
        val expanded: String,
        val controls: Int,
        val ariaLabel: Boolean,
        val popup: Boolean,
        val tabStop: Boolean,
        val primary: Boolean,
        val approvalSurface: Boolean,
        val children: Int,
        val textLength: Int,
    )
}
