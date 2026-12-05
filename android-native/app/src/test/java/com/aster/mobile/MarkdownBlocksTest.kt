package com.aster.mobile

import com.aster.mobile.ui.INLINE_CODE_TAG
import com.aster.mobile.ui.computeTableColumnWidths
import com.aster.mobile.ui.inlineMarkdown
import com.aster.mobile.ui.markdown.MarkdownBlocks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class MarkdownBlocksTest {

    @Test
    fun `blank lines split committed blocks`() {
        val f = MarkdownBlocks.splitFrontier("one\n\ntwo\n\nthree still typing")
        assertEquals(listOf("one", "two"), f.committed)
        assertEquals("three still typing", f.tail)
    }

    @Test
    fun `unclosed fence keeps everything in the tail`() {
        val text = "para\n\n```kotlin\nval x = 1\n\nmore code\n"
        val f = MarkdownBlocks.splitFrontier(text)
        assertEquals(listOf("para"), f.committed)
        assertTrue(f.tail.contains("```kotlin"))
        assertTrue(f.tail.contains("more code"))
    }

    @Test
    fun `closed fence commits the code block`() {
        val text = "before\n\n```kotlin\nval x = 1\n```\n\nafter"
        val blocks = MarkdownBlocks.parse(text)
        assertEquals(3, blocks.size)
        assertTrue(blocks[0] is MarkdownBlocks.Block.Paragraph)
        val code = blocks[1] as MarkdownBlocks.Block.Code
        assertEquals("kotlin", code.language)
        assertEquals("val x = 1", code.code)
        assertEquals(MarkdownBlocks.Block.Paragraph("after"), blocks[2])
    }

    @Test
    fun `headings bullets numbered and quote parse`() {
        assertEquals(
            MarkdownBlocks.Block.Heading(2, "Title"),
            MarkdownBlocks.parseBlock("## Title"),
        )
        val bullets = MarkdownBlocks.parseBlock("- a\n- b")
        assertEquals(MarkdownBlocks.Block.Bullets(listOf("a", "b")), bullets)
        val numbered = MarkdownBlocks.parseBlock("1. a\n2. b")
        assertEquals(MarkdownBlocks.Block.Numbered(listOf("a", "b")), numbered)
        assertEquals(MarkdownBlocks.Block.Quote("hi"), MarkdownBlocks.parseBlock("> hi"))
        assertEquals(MarkdownBlocks.Block.Divider, MarkdownBlocks.parseBlock("---"))
    }

    @Test
    fun `mixed document parses to ordered blocks`() {
        val doc = "# H\n\npara one\n\n- item\n\n```\ncode\n```\n\ntail para"
        val blocks = MarkdownBlocks.parse(doc)
        assertTrue(blocks[0] is MarkdownBlocks.Block.Heading)
        assertTrue(blocks.any { it is MarkdownBlocks.Block.Bullets })
        assertTrue(blocks.any { it is MarkdownBlocks.Block.Code })
        assertEquals(MarkdownBlocks.Block.Paragraph("tail para"), blocks.last())
    }

    @Test
    fun `fence without language and unterminated tail stay safe`() {
        val blocks = MarkdownBlocks.parse("```\npartial code")
        assertEquals(1, blocks.size)
        val code = blocks[0] as MarkdownBlocks.Block.Code
        assertEquals("", code.language)
        assertEquals("partial code", code.code)
    }

    @Test
    fun `gfm pipe table and tight mixed blocks without blank lines parse cleanly`() {
        val doc = """
            ### Summary
            Lead-in sentence
            - First point
            - Second point
            | Metric | Value |
            | --- | --- |
            | Latency | 12ms |
            | Errors | 0 |
            ```ts
            const ok = true;
            ```
        """.trimIndent()
        val blocks = MarkdownBlocks.parse(doc)
        assertEquals(5, blocks.size)
        assertEquals(MarkdownBlocks.Block.Heading(3, "Summary"), blocks[0])
        assertEquals(MarkdownBlocks.Block.Paragraph("Lead-in sentence"), blocks[1])
        assertEquals(MarkdownBlocks.Block.Bullets(listOf("First point", "Second point")), blocks[2])
        assertEquals(
            MarkdownBlocks.Block.Table(
                headers = listOf("Metric", "Value"),
                rows = listOf(listOf("Latency", "12ms"), listOf("Errors", "0")),
            ),
            blocks[3],
        )
        assertEquals(MarkdownBlocks.Block.Code("ts", "const ok = true;"), blocks[4])
    }

    @Test
    fun `ordered list interrupted by sub-bullets preserves explicit start numbers`() {
        val doc = """
            1. First
               - detail 1
            2. Second
               - detail 2
            3. Third
        """.trimIndent()
        val blocks = MarkdownBlocks.parse(doc)
        val numbered = blocks.filterIsInstance<MarkdownBlocks.Block.Numbered>()
        assertEquals(listOf(1, 2, 3), numbered.map { it.startIndex })
    }

    @Test
    fun `3-column table fits container width proportionally without clipping`() {
        val widths = computeTableColumnWidths(
            headers = listOf("维度", "Vercel 官方发布", "Hacker News 社区"),
            rows = listOf(listOf("核心焦点", "云端沙箱、存储快照、代码模型", "Agent 失控风险、成本与开源工具")),
            containerWidthDp = 380f,
        )
        assertEquals(3, widths.size)
        assertEquals(380f, widths.sum(), 0.5f)
        // Narrow first column takes less width than content-heavy columns 2 and 3
        assertTrue(widths[0] < widths[1])
        assertTrue(widths[0] < widths[2])
    }

    @Test
    fun `inline code uses annotation tags instead of blocky SpanStyle backgrounds and handles escapes`() {
        val annotated = inlineMarkdown("`tdd` skill 保存在 `/data/skills/tdd/SKILL.md`（通过 `skill_load` 调用）")
        val codeSpans = annotated.getStringAnnotations(INLINE_CODE_TAG, 0, annotated.length)
        assertEquals(3, codeSpans.size)
        assertEquals(
            listOf("tdd", "/data/skills/tdd/SKILL.md", "skill_load"),
            codeSpans.map { annotated.text.substring(it.start, it.end).trim('\u2009', ' ') },
        )
        // Must NOT set SpanStyle.background (which paints full-line-height unrounded blocks)
        assertTrue(annotated.spanStyles.all { it.item.background.value == 0UL || it.item.background == androidx.compose.ui.graphics.Color.Unspecified })

        // Backslash escapes and multi-backtick code spans work cleanly
        val escaped = inlineMarkdown("""\*literal\* and ``a `b` c`` and foo_bar_baz""")
        assertEquals("*literal* and \u2009a `b` c\u2009 and foo_bar_baz", escaped.text)
    }
}
