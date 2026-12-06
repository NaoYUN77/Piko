package com.aster.mobile.ui

/**
 * Pure-JVM display formatters ported from `web/src/features/usage/format.ts`
 * and the automations page — kept Android-free so unit tests pin the behaviour.
 */
object Format {

    /** 1234 → "1.2K", 2_340_000 → "2.34M" (same breakpoints as the web). */
    fun compactTokens(tokens: Long): String {
        if (tokens <= 0) return "0"
        if (tokens < 1_000) return tokens.toString()
        if (tokens < 1_000_000) {
            val v = tokens / 1_000.0
            return "${if (v >= 100) v.toInt().toString() else trimZeros(v, 1)}K"
        }
        if (tokens < 1_000_000_000) {
            val v = tokens / 1_000_000.0
            return "${if (v >= 100) v.toInt().toString() else trimZeros(v, 2)}M"
        }
        return "${trimZeros(tokens / 1_000_000_000.0, 2)}B"
    }

    private fun trimZeros(v: Double, digits: Int): String {
        val s = "%.${digits}f".format(v)
        return s.trimEnd('0').trimEnd('.')
    }

    fun percent(ratio: Double?): String {
        if (ratio == null || ratio.isNaN() || ratio.isInfinite()) return "—"
        val pct = (ratio * 100).coerceIn(0.0, 100.0)
        val s = "%.1f".format(pct).trimEnd('0').trimEnd('.')
        return "$s%"
    }

    fun usd(cost: Double?): String {
        if (cost == null || cost.isNaN() || cost.isInfinite() || cost <= 0) return "—"
        return when {
            cost < 0.01 -> "$${"%.4f".format(cost)}"
            cost < 10 -> "$${"%.2f".format(cost)}"
            else -> "$${"%.1f".format(cost)}"
        }
    }

    fun sourceLabel(source: String): String = when (source) {
        "main" -> "对话"
        "subagent" -> "后台子任务"
        "dreaming" -> "记忆整理"
        "routine" -> "定时任务"
        "compaction" -> "上下文压缩"
        else -> source.ifBlank { "其他" }
    }

    /** ISO-8601 → `MM-dd HH:mm` for compact lists (tolerant of missing parts). */
    fun isoShort(iso: String?): String {
        if (iso.isNullOrBlank()) return "—"
        val m = Regex("(\\d{4})-(\\d{2})-(\\d{2})[T ](\\d{2}):(\\d{2})").find(iso)
            ?: return iso.take(16)
        val g = m.groupValues
        return "${g[2]}-${g[3]} ${g[4]}:${g[5]}"
    }

    /** Millis → `MM-dd HH:mm`. */
    fun epochShort(ms: Long): String {
        if (ms <= 0) return "—"
        val d = java.util.Date(ms)
        return java.text.SimpleDateFormat("MM-dd HH:mm", java.util.Locale.US).format(d)
    }

    /** Routine schedule → human-readable summary. */
    fun routineScheduleLabel(kind: String, at: String?, days: List<Int>, minutes: Int?): String {
        val dayNames = listOf("日", "一", "二", "三", "四", "五", "六")
        return when (kind) {
            "once" -> "单次 ${isoShort(at)}".trim()
            "daily" -> "每天 ${at ?: ""}".trim()
            "weekly" -> {
                val names = days.mapNotNull { dayNames.getOrNull(it) }.joinToString("、")
                "每周$names ${at ?: ""}".trim()
            }
            "every" -> "每 ${minutes ?: 0} 分钟"
            else -> kind.ifBlank { "自定义日程" }
        }
    }

    private const val MAX_BUDGET_TOKENS = 1_000_000_000L

    /**
     * Parse `"500k"`, `"1.5M"`, `"300000"` → token count; `""`/`"0"` → null
     * (clears the budget); anything else → [INVALID_BUDGET].
     */
    const val INVALID_BUDGET: Long = -1L

    fun parseBudgetInput(raw: String): Long? {
        val t = raw.trim().replace(",", "")
        if (t.isEmpty() || t == "0") return null
        val m = Regex("""^(\d+(?:\.\d+)?)\s*([kKmM])?$""").find(t) ?: return INVALID_BUDGET
        val num = m.groupValues[1].toDoubleOrNull() ?: return INVALID_BUDGET
        if (num <= 0) return INVALID_BUDGET
        val mult = when (m.groupValues[2].lowercase()) {
            "m" -> 1_000_000L
            "k" -> 1_000L
            else -> 1L
        }
        val total = Math.round(num * mult)
        return if (total in 1..MAX_BUDGET_TOKENS) total else INVALID_BUDGET
    }
}
