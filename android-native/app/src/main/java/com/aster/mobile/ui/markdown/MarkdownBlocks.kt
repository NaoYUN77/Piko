package com.aster.mobile.ui.markdown

/**
 * Block-level markdown splitter + parser (GFM subset: headings, paragraphs,
 * fenced code blocks, bullet/numbered lists, blockquotes, horizontal rules,
 * and pipe tables).
 *
 * The "commit frontier" strategy for streaming: scan the live text for closed
 * block boundaries (blank lines outside fenced code); committed blocks are
 * parsed once into immutable [Block]s and never re-parsed — only the open tail
 * re-renders. Pure Kotlin, unit-testable without Android.
 */
object MarkdownBlocks {

    sealed interface Block {
        data class Heading(val level: Int, val text: String) : Block
        data class Paragraph(val text: String) : Block
        data class Code(val language: String, val code: String) : Block
        data class Bullets(val items: List<String>) : Block
        data class Numbered(val items: List<String>, val startIndex: Int = 1) : Block
        data class Quote(val text: String) : Block
        data class Table(val headers: List<String>, val rows: List<List<String>>) : Block
        data object Divider : Block
    }

    /** Result of frontier splitting: closed raw blocks + the still-open tail. */
    data class Frontier(val committed: List<String>, val tail: String)

    private val HEADING_RE = Regex("^\\s*(#{1,6})\\s+(.*)$")
    private val DIVIDER_RE = Regex("^\\s*(?:-{3,}|\\*{3,}|_{3,})\\s*$")
    private val BULLET_RE = Regex("^\\s*[-*+]\\s+(.*)$")
    private val NUMBERED_RE = Regex("^\\s*(\\d+)[.)]\\s+(.*)$")
    private val TABLE_SEP_RE = Regex("^\\s*\\|?\\s*:?-{3,}:?\\s*(?:\\|\\s*:?-{3,}:?\\s*)*\\|?\\s*$")

    /**
     * Split raw markdown at blank-line boundaries that sit OUTSIDE fenced code blocks.
     * A fence opened but not yet closed keeps everything after it in the tail so the
     * code block is parsed exactly once when it completes.
     */
    fun splitFrontier(text: String): Frontier {
        if (text.isBlank()) return Frontier(emptyList(), text)
        val committed = ArrayList<String>()
        val current = StringBuilder()
        var inFence = false
        val lines = text.split('\n')
        for (line in lines) {
            val trimmed = line.trim()
            if (trimmed.startsWith("```")) {
                inFence = !inFence
                current.append(line).append('\n')
                continue
            }
            if (!inFence && trimmed.isEmpty()) {
                val block = current.toString().trimEnd('\n')
                if (block.isNotBlank()) committed += block
                current.setLength(0)
                continue
            }
            current.append(line).append('\n')
        }
        return Frontier(committed, current.toString().trimEnd('\n'))
    }

    /** Parse a single raw chunk into one or more [Block]s (handles mixed blocks without blank lines). */
    fun parseBlocks(raw: String): List<Block> {
        if (raw.isBlank()) return emptyList()
        val lines = raw.replace("\r\n", "\n").split('\n')
        val out = ArrayList<Block>()
        var i = 0

        while (i < lines.size) {
            val line = lines[i]
            val trimmed = line.trim()
            if (trimmed.isEmpty()) {
                i += 1
                continue
            }

            // 1. Fenced code block
            if (trimmed.startsWith("```")) {
                val lang = trimmed.removePrefix("```").trim()
                val body = ArrayList<String>()
                i += 1
                while (i < lines.size && !lines[i].trim().startsWith("```")) {
                    body += lines[i]
                    i += 1
                }
                if (i < lines.size && lines[i].trim().startsWith("```")) i += 1
                out += Block.Code(lang, body.joinToString("\n"))
                continue
            }

            // 2. Horizontal rule
            if (DIVIDER_RE.matches(trimmed)) {
                out += Block.Divider
                i += 1
                continue
            }

            // 3. ATX Heading
            val heading = HEADING_RE.matchEntire(line)
            if (heading != null) {
                out += Block.Heading(
                    level = heading.groupValues[1].length.coerceIn(1, 6),
                    text = heading.groupValues[2].trim(),
                )
                i += 1
                continue
            }

            // 4. GFM Pipe Table (header row + separator row + 0+ data rows)
            if (isTableStart(lines, i)) {
                val headers = splitTableRow(lines[i])
                i += 2 // skip header + separator
                val rows = ArrayList<List<String>>()
                while (i < lines.size) {
                    val rowLine = lines[i].trim()
                    if (rowLine.isEmpty() || !rowLine.contains('|')) break
                    if (HEADING_RE.matches(lines[i]) || rowLine.startsWith("```") || DIVIDER_RE.matches(rowLine)) break
                    val cells = splitTableRow(lines[i])
                    if (cells.isEmpty()) break
                    rows += normalizeRow(cells, headers.size)
                    i += 1
                }
                out += Block.Table(headers, rows)
                continue
            }

            // 5. Blockquote
            if (trimmed.startsWith(">")) {
                val quoteLines = ArrayList<String>()
                while (i < lines.size && lines[i].trimStart().startsWith(">")) {
                    quoteLines += lines[i].trimStart().removePrefix(">").trim()
                    i += 1
                }
                out += Block.Quote(quoteLines.joinToString("\n"))
                continue
            }

            // 6. Unordered bullet list
            if (BULLET_RE.matches(line)) {
                val items = ArrayList<String>()
                while (i < lines.size) {
                    val m = BULLET_RE.matchEntire(lines[i])
                    if (m != null) {
                        items += m.groupValues[1].trim()
                        i += 1
                    } else if (lines[i].startsWith("  ") && lines[i].isNotBlank() && items.isNotEmpty() && !isStructuralLine(lines, i)) {
                        items[items.lastIndex] = "${items.last()}\n${lines[i].trim()}"
                        i += 1
                    } else {
                        break
                    }
                }
                out += Block.Bullets(items)
                continue
            }

            // 7. Ordered numbered list
            if (NUMBERED_RE.matches(line)) {
                val firstMatch = NUMBERED_RE.matchEntire(line)
                val startIndex = firstMatch?.groupValues?.get(1)?.toIntOrNull()?.coerceAtLeast(1) ?: 1
                val items = ArrayList<String>()
                while (i < lines.size) {
                    val m = NUMBERED_RE.matchEntire(lines[i])
                    if (m != null) {
                        items += m.groupValues[2].trim()
                        i += 1
                    } else if (lines[i].startsWith("  ") && lines[i].isNotBlank() && items.isNotEmpty() && !isStructuralLine(lines, i)) {
                        items[items.lastIndex] = "${items.last()}\n${lines[i].trim()}"
                        i += 1
                    } else {
                        break
                    }
                }
                out += Block.Numbered(items, startIndex = startIndex)
                continue
            }

            // 8. Paragraph — collect contiguous plain lines until blank or next structural block
            val para = ArrayList<String>()
            while (i < lines.size) {
                val l = lines[i]
                if (l.isBlank()) break
                if (para.isNotEmpty() && isStructuralLine(lines, i)) break
                para += l.trimEnd()
                i += 1
            }
            if (para.isNotEmpty()) {
                out += Block.Paragraph(para.joinToString("\n").trim())
            }
        }

        return out
    }

    /** Convenience helper preserving single-block callers. */
    fun parseBlock(raw: String): Block = parseBlocks(raw).firstOrNull() ?: Block.Paragraph(raw.trim())

    /** Parse an entire (complete) document — used for history messages & final live text. */
    fun parse(text: String): List<Block> = parseBlocks(text)

    private fun isStructuralLine(lines: List<String>, index: Int): Boolean {
        val line = lines[index]
        val trimmed = line.trim()
        return trimmed.startsWith("```") ||
            DIVIDER_RE.matches(trimmed) ||
            HEADING_RE.matches(line) ||
            trimmed.startsWith(">") ||
            BULLET_RE.matches(line) ||
            NUMBERED_RE.matches(line) ||
            isTableStart(lines, index)
    }

    private fun isTableStart(lines: List<String>, index: Int): Boolean {
        if (index + 1 >= lines.size) return false
        val header = lines[index].trim()
        val sep = lines[index + 1].trim()
        if (!header.contains('|') || !sep.contains('-')) return false
        if (!TABLE_SEP_RE.matches(sep)) return false
        val headerCells = splitTableRow(header)
        val sepCells = splitTableRow(sep)
        return headerCells.size >= 2 && sepCells.size >= 2
    }

    private fun splitTableRow(line: String): List<String> {
        var trimmed = line.trim()
        if (trimmed.startsWith("|")) trimmed = trimmed.substring(1)
        if (trimmed.endsWith("|")) trimmed = trimmed.substring(0, trimmed.length - 1)
        return trimmed.split('|').map { it.trim() }
    }

    private fun normalizeRow(cells: List<String>, width: Int): List<String> {
        if (cells.size == width) return cells
        if (cells.size > width) return cells.take(width)
        return cells + List(width - cells.size) { "" }
    }
}
