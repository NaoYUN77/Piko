package com.aster.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.ui.markdown.MarkdownBlocks
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.delay

/** Always-dark code card palette (matches Grok/editor dark code blocks even on light theme). */
private val CodeCardBg = Color(0xFF141418)
private val CodeHeaderBg = Color(0xFF1C1C23)
private val CodeBorder = Color(0xFF2A2A34)
private val CodeFg = Color(0xFFEAEAEF)
private val CodeMuted = Color(0xFF9A9AA6)
private val CodeKeyword = Color(0xFFC4B5FD)
private val CodeString = Color(0xFF86EFAC)
private val CodeComment = Color(0xFF71717A)
private val CodeNumber = Color(0xFFFCD34D)
private val InlineCodeDarkBg = Color(0xFF1D1D24)
private val InlineCodeDarkBorder = Color(0xFF2E2E3A)
private val InlineCodeDarkFg = Color(0xFFEAEAF0)
internal const val INLINE_CODE_TAG = "inline_code"
private const val ESCAPABLE_PUNCT = "\\`*_{}[]()#+-.!~|"

private val CODE_KEYWORDS = setOf(
    "async", "await", "break", "case", "catch", "class", "const", "continue",
    "data", "def", "default", "do", "elif", "else", "enum", "export", "extends",
    "false", "finally", "for", "from", "fun", "function", "if", "implements",
    "import", "in", "interface", "is", "let", "match", "new", "nil", "null",
    "object", "override", "package", "private", "public", "readonly", "return",
    "sealed", "static", "struct", "super", "switch", "this", "throw", "true",
    "try", "type", "typeof", "undefined", "val", "var", "void", "when", "while",
)

/**
 * Pure-JVM: index just past a bare `http(s)://` URL that starts at [start].
 * Runs to whitespace, then strips trailing prose punctuation so
 * `(见 https://a.b/c).` keeps the bracket outside the link.
 */
internal fun bareUrlEnd(text: String, start: Int): Int {
    var end = start
    while (end < text.length && !text[end].isWhitespace()) end++
    while (end > start && text[end - 1] in ".,;:!?)]}>\"'）。，；：！？、）》」』】") end--
    return end
}

/** Inline markdown -> AnnotatedString: **bold**, *italic*, ~~strike~~, `code`, [text](url), bare URLs, escapes. */
fun inlineMarkdown(
    text: String,
    linkTag: String = "url",
    codeBg: Color = InlineCodeDarkBg,
    codeColor: Color = InlineCodeDarkFg,
    linkColor: Color = Color(0xFF7EB8FF),
): AnnotatedString = buildAnnotatedString {
    var i = 0
    val n = text.length
    while (i < n) {
        when {
            // Backslash escape for Markdown punctuation (\*, \_, \`, \\, \[, etc.)
            text[i] == '\\' && i + 1 < n && text[i + 1] in ESCAPABLE_PUNCT -> {
                append(text[i + 1])
                i += 2
            }
            text.startsWith("**", i) -> {
                val end = text.indexOf("**", i + 2)
                if (end > i + 2) {
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                        append(inlineMarkdown(text.substring(i + 2, end), linkTag, codeBg, codeColor, linkColor))
                    }
                    i = end + 2
                } else { append(text[i]); i += 1 }
            }
            text.startsWith("~~", i) -> {
                val end = text.indexOf("~~", i + 2)
                if (end > i + 2) {
                    withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                        append(inlineMarkdown(text.substring(i + 2, end), linkTag, codeBg, codeColor, linkColor))
                    }
                    i = end + 2
                } else { append(text[i]); i += 1 }
            }
            text[i] == '`' -> {
                var ticks = 0
                while (i + ticks < n && text[i + ticks] == '`') ticks++
                val delim = "`".repeat(ticks)
                var searchFrom = i + ticks
                var close = -1
                while (searchFrom < n) {
                    val found = text.indexOf(delim, searchFrom)
                    if (found < 0) break
                    // Ensure exact delimiter length (not part of a longer run of backticks).
                    val afterFound = found + ticks
                    val prevIsTick = found > i + ticks && text[found - 1] == '`'
                    val nextIsTick = afterFound < n && text[afterFound] == '`'
                    if (!prevIsTick && !nextIsTick) {
                        close = found
                        break
                    }
                    searchFrom = found + 1
                }
                if (close > i + ticks) {
                    var raw = text.substring(i + ticks, close)
                    if (raw.length >= 2 && raw.startsWith(' ') && raw.endsWith(' ') && raw.any { it != ' ' }) {
                        raw = raw.substring(1, raw.length - 1)
                    }
                    // Add subtle outer hair space when adjacent to non-whitespace so rounded pill never crowds text.
                    val prevChar = if (i > 0) text[i - 1] else ' '
                    if (length > 0 && !prevChar.isWhitespace() && prevChar !in "([（【「『") {
                        append("\u200A")
                    }
                    pushStringAnnotation(INLINE_CODE_TAG, "1")
                    withStyle(
                        SpanStyle(
                            fontFamily = FontFamily.Monospace,
                            fontSize = 13.sp,
                            color = codeColor,
                        ),
                    ) { append("\u2009$raw\u2009") }
                    pop()
                    val nextIndex = close + ticks
                    if (nextIndex < n && !text[nextIndex].isWhitespace() && text[nextIndex] !in ".,;:!?)]）。，；：！？、）】」』") {
                        append("\u200A")
                    }
                    i = nextIndex
                } else {
                    append(delim)
                    i += ticks
                }
            }
            text.startsWith("[", i) -> {
                val close = text.indexOf("](", i)
                val urlEnd = if (close > 0) text.indexOf(')', close + 2) else -1
                if (close > i && urlEnd > close + 2) {
                    val label = text.substring(i + 1, close)
                    val url = text.substring(close + 2, urlEnd)
                    if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("mailto:")) {
                        pushStringAnnotation(linkTag, url)
                        withStyle(
                            SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline),
                        ) { append(label) }
                        pop()
                    } else {
                        append(label)
                    }
                    i = urlEnd + 1
                } else { append(text[i]); i += 1 }
            }
            text.startsWith("http://", i) || text.startsWith("https://", i) -> {
                val end = bareUrlEnd(text, i)
                if (end > i + "http://".length) {
                    val url = text.substring(i, end)
                    pushStringAnnotation(linkTag, url)
                    withStyle(
                        SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline),
                    ) { append(url) }
                    pop()
                    i = end
                } else { append(text[i]); i += 1 }
            }
            (text[i] == '*' || text[i] == '_') -> {
                val marker = text[i]
                val end = text.indexOf(marker, i + 1)
                val prevIsWord = i > 0 && text[i - 1].isLetterOrDigit()
                val nextIsWord = end >= 0 && end + 1 < n && text[end + 1].isLetterOrDigit()
                if (end > i + 1 && !text.startsWith("**", i) && !(marker == '_' && (prevIsWord || nextIsWord))) {
                    withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                        append(inlineMarkdown(text.substring(i + 1, end), linkTag, codeBg, codeColor, linkColor))
                    }
                    i = end + 1
                } else { append(text[i]); i += 1 }
            }
            else -> { append(text[i]); i += 1 }
        }
    }
}

/** Lightweight token tinting for fenced code blocks so keywords, strings, comments, and numbers pop cleanly. */
internal fun highlightCode(code: String): AnnotatedString = buildAnnotatedString {
    val lines = code.split('\n')
    lines.forEachIndexed { lineIdx, line ->
        var i = 0
        val n = line.length
        while (i < n) {
            when {
                // Line comments: // or #
                line.startsWith("//", i) || (line[i] == '#' && (i == 0 || line[i - 1].isWhitespace())) -> {
                    withStyle(SpanStyle(color = CodeComment, fontStyle = FontStyle.Italic)) {
                        append(line.substring(i))
                    }
                    i = n
                }
                // Quoted strings: "...", '...', `...`
                line[i] == '"' || line[i] == '\'' || line[i] == '`' -> {
                    val quote = line[i]
                    var end = i + 1
                    while (end < n) {
                        if (line[end] == '\\' && end + 1 < n) {
                            end += 2
                        } else if (line[end] == quote) {
                            end += 1
                            break
                        } else {
                            end += 1
                        }
                    }
                    withStyle(SpanStyle(color = CodeString)) {
                        append(line.substring(i, end))
                    }
                    i = end
                }
                // Numeric literals
                line[i].isDigit() && (i == 0 || !line[i - 1].isLetterOrDigit() && line[i - 1] != '_') -> {
                    var end = i + 1
                    while (end < n && (line[end].isLetterOrDigit() || line[end] == '.' || line[end] == '_')) end++
                    withStyle(SpanStyle(color = CodeNumber)) {
                        append(line.substring(i, end))
                    }
                    i = end
                }
                // Identifiers / keywords
                line[i].isLetter() || line[i] == '_' -> {
                    var end = i + 1
                    while (end < n && (line[end].isLetterOrDigit() || line[end] == '_')) end++
                    val word = line.substring(i, end)
                    if (word in CODE_KEYWORDS) {
                        withStyle(SpanStyle(color = CodeKeyword, fontWeight = FontWeight.Medium)) {
                            append(word)
                        }
                    } else {
                        append(word)
                    }
                    i = end
                }
                else -> {
                    append(line[i])
                    i += 1
                }
            }
        }
        if (lineIdx < lines.lastIndex) append('\n')
    }
}

/** Clickable markdown text with rounded, line-inset inline-code pills (never fuses across lines). */
@Composable
fun MarkdownText(
    text: String,
    fontSize: Int = 15,
    color: Color = Color.Unspecified,
    modifier: Modifier = Modifier,
    fontWeight: FontWeight = FontWeight.Normal,
    lineHeight: TextUnit = TextUnit.Unspecified,
) {
    val uriHandler = LocalUriHandler.current
    val fg = if (color == Color.Unspecified) Piko.foreground.copy(alpha = 0.94f) else color
    val isLight = Piko.stage == Color(0xFFFFFFFF)
    val inlineBg = if (isLight) Piko.chip else InlineCodeDarkBg
    val inlineBorder = if (isLight) Piko.border.copy(alpha = 0.7f) else InlineCodeDarkBorder
    val codeFg = if (isLight) Piko.foreground else InlineCodeDarkFg
    val linkColor = Piko.link
    val annotated = remember(text, inlineBg, codeFg, linkColor) {
        inlineMarkdown(text, codeBg = inlineBg, codeColor = codeFg, linkColor = linkColor)
    }
    var layoutResult by remember(annotated) { mutableStateOf<TextLayoutResult?>(null) }
    val resolvedLineHeight = if (lineHeight != TextUnit.Unspecified) lineHeight else (fontSize + 10).sp

    val pillModifier = Modifier.drawBehind {
        val layout = layoutResult ?: return@drawBehind
        val codeRanges = annotated.getStringAnnotations(INLINE_CODE_TAG, 0, annotated.length)
        if (codeRanges.isEmpty()) return@drawBehind
        val corner = CornerRadius(5.dp.toPx(), 5.dp.toPx())
        val stroke = Stroke(width = 0.75.dp.toPx())
        val padH = 1.5.dp.toPx()
        val minInsetV = 3.dp.toPx()
        for (range in codeRanges) {
            if (range.start >= range.end || range.start >= annotated.length) continue
            val start = range.start.coerceIn(0, annotated.length - 1)
            val end = range.end.coerceIn(start + 1, annotated.length)
            val startLine = layout.getLineForOffset(start)
            val endLine = layout.getLineForOffset(end - 1)
            for (line in startLine..endLine) {
                val segStart = maxOf(start, layout.getLineStart(line))
                val segEnd = minOf(end, layout.getLineEnd(line, visibleEnd = true))
                if (segStart >= segEnd) continue
                val firstBox = layout.getBoundingBox(segStart)
                val lastBox = layout.getBoundingBox(segEnd - 1)
                val lineTop = layout.getLineTop(line)
                val lineBottom = layout.getLineBottom(line)
                val lineH = lineBottom - lineTop
                val insetV = (lineH * 0.16f).coerceAtLeast(minInsetV)
                val top = lineTop + insetV
                val bottom = (lineBottom - insetV).coerceAtLeast(top + 2f)
                val left = (minOf(firstBox.left, lastBox.left) - padH).coerceAtLeast(0f)
                val right = (maxOf(firstBox.right, lastBox.right) + padH).coerceAtMost(size.width)
                val pillWidth = (right - left).coerceAtLeast(2f)
                val pillHeight = bottom - top
                drawRoundRect(
                    color = inlineBg,
                    topLeft = Offset(left, top),
                    size = Size(pillWidth, pillHeight),
                    cornerRadius = corner,
                )
                drawRoundRect(
                    color = inlineBorder,
                    topLeft = Offset(left, top),
                    size = Size(pillWidth, pillHeight),
                    cornerRadius = corner,
                    style = stroke,
                )
            }
        }
    }

    val linkModifier = Modifier.pointerInput(annotated) {
        detectTapGestures { pos ->
            val layout = layoutResult ?: return@detectTapGestures
            val offset = layout.getOffsetForPosition(pos)
            annotated.getStringAnnotations("url", offset, offset).firstOrNull()?.let {
                runCatching { uriHandler.openUri(it.item) }
            }
        }
    }

    Text(
        text = annotated,
        modifier = modifier.then(pillModifier).then(linkModifier),
        style = TextStyle(
            color = fg,
            fontSize = fontSize.sp,
            lineHeight = resolvedLineHeight,
            fontWeight = fontWeight,
        ),
        onTextLayout = { layoutResult = it },
    )
}

/** Render one parsed block (immutable — reused by streaming commit-frontier items). */
@Composable
fun MarkdownBlockView(block: MarkdownBlocks.Block) {
    when (block) {
        is MarkdownBlocks.Block.Heading -> {
            val sizeSp = when (block.level) {
                1 -> 20
                2 -> 18
                3 -> 16
                else -> 15
            }
            MarkdownText(
                text = block.text,
                fontSize = sizeSp,
                color = Piko.foreground,
                fontWeight = FontWeight.SemiBold,
                lineHeight = (sizeSp + 8).sp,
                modifier = Modifier.padding(top = 6.dp, bottom = 2.dp),
            )
        }
        is MarkdownBlocks.Block.Paragraph -> MarkdownText(block.text)
        is MarkdownBlocks.Block.Quote -> Row(
            Modifier
                .fillMaxWidth()
                .height(IntrinsicSize.Min)
                .padding(vertical = 2.dp),
        ) {
            Box(
                Modifier
                    .width(3.dp)
                    .fillMaxHeight()
                    .clip(RoundedCornerShape(999.dp))
                    .background(Piko.textMuted.copy(alpha = 0.55f)),
            )
            Spacer(Modifier.width(12.dp))
            MarkdownText(
                block.text,
                color = Piko.textSecondary,
                modifier = Modifier.weight(1f),
            )
        }
        is MarkdownBlocks.Block.Code -> CodeBlockView(block.language, block.code)
        is MarkdownBlocks.Block.Bullets -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            block.items.forEach { item ->
                Row(Modifier.fillMaxWidth()) {
                    Text(
                        "•",
                        color = Piko.textSecondary,
                        fontSize = 15.sp,
                        lineHeight = 24.sp,
                        modifier = Modifier.padding(start = 2.dp, end = 10.dp),
                    )
                    MarkdownText(item, modifier = Modifier.weight(1f))
                }
            }
        }
        is MarkdownBlocks.Block.Numbered -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            block.items.forEachIndexed { idx, item ->
                Row(Modifier.fillMaxWidth()) {
                    Text(
                        "${block.startIndex + idx}.",
                        color = Piko.textSecondary,
                        fontSize = 14.sp,
                        lineHeight = 24.sp,
                        fontFamily = FontFamily.Monospace,
                        modifier = Modifier.widthIn(min = 24.dp).padding(end = 6.dp),
                    )
                    MarkdownText(item, modifier = Modifier.weight(1f))
                }
            }
        }
        is MarkdownBlocks.Block.Table -> TableBlockView(block.headers, block.rows)
        MarkdownBlocks.Block.Divider -> Box(
            Modifier
                .fillMaxWidth()
                .padding(vertical = 6.dp)
                .height(1.dp)
                .background(Piko.border.copy(alpha = 0.75f)),
        )
    }
}

/** Visual length estimate for proportional table column sizing (CJK chars count as 2). */
internal fun visualCharUnits(text: String): Float {
    var total = 0f
    for (ch in text.trim()) {
        total += if (ch.code > 0x2E7F) 2f else 1f
    }
    return total
}

/**
 * Pure-JVM column width allocator for Markdown tables:
 * - For <= 3 columns, distributes [containerWidthDp] proportionally by content length
 *   (with a readable floor) so the entire table fits inside mobile viewports with zero clipping.
 * - For 4+ columns, assigns readable minimum widths and lets the container scroll horizontally.
 */
internal fun computeTableColumnWidths(
    headers: List<String>,
    rows: List<List<String>>,
    containerWidthDp: Float,
): List<Float> {
    val colCount = headers.size.coerceAtLeast(1)
    val safeContainer = containerWidthDp.coerceAtLeast(240f)
    val rawWeights = (0 until colCount).map { col ->
        val headerUnits = visualCharUnits(headers.getOrElse(col) { "" })
        val maxRowUnits = rows.maxOfOrNull { row -> visualCharUnits(row.getOrElse(col) { "" }) } ?: 0f
        maxOf(headerUnits, maxRowUnits).coerceIn(6f, 28f)
    }

    if (colCount <= 3) {
        val minCol = if (colCount == 3) 76f else 100f
        val extraPool = (safeContainer - minCol * colCount).coerceAtLeast(0f)
        val weightSum = rawWeights.sum().coerceAtLeast(1f)
        return rawWeights.map { w -> minCol + extraPool * (w / weightSum) }
    }

    val minWidths = rawWeights.map { w -> if (w <= 10f) 92f else 136f }
    val minSum = minWidths.sum()
    if (minSum >= safeContainer) return minWidths
    val scale = safeContainer / minSum
    return minWidths.map { it * scale }
}

@Composable
private fun TableBlockView(headers: List<String>, rows: List<List<String>>) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val dividerAllowance = 0.5f * (headers.size - 1).coerceAtLeast(0)
        val innerPoolDp = (maxWidth.value - 2f - dividerAllowance).coerceAtLeast(240f)
        val colWidths = remember(headers, rows, innerPoolDp) {
            computeTableColumnWidths(headers, rows, innerPoolDp)
        }
        val totalWidth = (colWidths.sum() + dividerAllowance).dp
        val needsScroll = colWidths.sum() + dividerAllowance > maxWidth.value - 1f
        val scrollModifier = if (needsScroll) Modifier.horizontalScroll(rememberScrollState()) else Modifier

        Box(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .border(1.dp, Piko.border, RoundedCornerShape(12.dp))
                .background(Piko.card)
                .then(scrollModifier),
        ) {
            Column(Modifier.width(totalWidth)) {
                // Header row with full-width inset shading
                Row(
                    Modifier
                        .width(totalWidth)
                        .height(IntrinsicSize.Min)
                        .background(Piko.inset),
                ) {
                    headers.forEachIndexed { idx, header ->
                        Box(
                            Modifier
                                .width(colWidths[idx].dp)
                                .padding(horizontal = 10.dp, vertical = 9.dp),
                        ) {
                            MarkdownText(
                                text = header,
                                fontSize = 13,
                                color = Piko.foreground,
                                fontWeight = FontWeight.SemiBold,
                                lineHeight = 19.sp,
                            )
                        }
                        if (idx < headers.lastIndex) {
                            Box(
                                Modifier
                                    .width(0.5.dp)
                                    .fillMaxHeight()
                                    .background(Piko.hairline),
                            )
                        }
                    }
                }
                Box(Modifier.width(totalWidth).height(1.dp).background(Piko.border))

                // Data rows with explicit full-width dividers
                rows.forEachIndexed { rowIdx, cells ->
                    Row(Modifier.width(totalWidth).height(IntrinsicSize.Min)) {
                        headers.indices.forEach { idx ->
                            val cell = cells.getOrElse(idx) { "" }
                            Box(
                                Modifier
                                    .width(colWidths[idx].dp)
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                            ) {
                                MarkdownText(cell, fontSize = 13)
                            }
                            if (idx < headers.lastIndex) {
                                Box(
                                    Modifier
                                        .width(0.5.dp)
                                        .fillMaxHeight()
                                        .background(Piko.hairline.copy(alpha = 0.7f)),
                                )
                            }
                        }
                    }
                    if (rowIdx < rows.lastIndex) {
                        Box(Modifier.width(totalWidth).height(0.5.dp).background(Piko.hairline))
                    }
                }
            }
        }
    }
}

@Composable
fun CodeBlockView(language: String, code: String) {
    val clipboard = LocalClipboardManager.current
    var copied by remember(code) { mutableStateOf(false) }
    val highlighted = remember(code) { highlightCode(code) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1600)
            copied = false
        }
    }

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = CodeCardBg,
        border = BorderStroke(1.dp, CodeBorder),
        modifier = Modifier.fillMaxWidth().padding(vertical = 2.dp),
    ) {
        Column(Modifier.fillMaxWidth()) {
            // Distinct dark header bar: language label left + copy pill right
            Row(
                Modifier
                    .fillMaxWidth()
                    .background(CodeHeaderBg)
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    language.ifBlank { "code" }.lowercase(),
                    color = CodeMuted,
                    fontSize = 11.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier.weight(1f),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Color(0xFF262630))
                        .clickable {
                            clipboard.setText(AnnotatedString(code))
                            copied = true
                        }
                        .padding(horizontal = 9.dp, vertical = 4.dp),
                ) {
                    Icon(
                        if (copied) Icons.Outlined.Check else Icons.Outlined.ContentCopy,
                        contentDescription = if (copied) "已复制" else "复制代码",
                        tint = if (copied) CodeString else CodeMuted,
                        modifier = Modifier.size(12.dp),
                    )
                    Spacer(Modifier.width(4.dp))
                    Text(
                        if (copied) "已复制" else "复制",
                        color = if (copied) CodeString else CodeFg,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            Box(Modifier.fillMaxWidth().height(1.dp).background(CodeBorder))
            // Horizontally scrollable dark code body
            Box(
                Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 12.dp),
            ) {
                Text(
                    highlighted,
                    color = CodeFg,
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.5.sp,
                    lineHeight = 20.sp,
                )
            }
        }
    }
}

/** Full-document renderer for final/history messages. */
@Composable
fun MarkdownView(text: String, modifier: Modifier = Modifier) {
    val blocks = remember(text) { MarkdownBlocks.parse(text) }
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        blocks.forEach { MarkdownBlockView(it) }
        if (blocks.isEmpty()) MarkdownText(text)
    }
}
