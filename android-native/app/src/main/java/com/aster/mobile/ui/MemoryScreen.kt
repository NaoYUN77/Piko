package com.aster.mobile.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Restore
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.aster.mobile.net.ApiException
import com.aster.mobile.net.MemoryFileEntryDto
import com.aster.mobile.net.MemoryOverviewResponse
import com.aster.mobile.net.MemorySearchHitDto
import com.aster.mobile.net.MemorySnapshotDto
import com.aster.mobile.net.MemoryWorkingStateDto
import com.aster.mobile.state.PikoViewModel
import com.aster.mobile.ui.theme.Piko
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val MEMORY_TIME_FMT = DateTimeFormatter.ofPattern("MM-dd HH:mm")

private fun formatMemoryTime(iso: String): String = runCatching {
    Instant.parse(iso).atZone(ZoneId.systemDefault()).format(MEMORY_TIME_FMT)
}.getOrDefault(iso.take(16))

private fun formatMemoryBytes(bytes: Long): String =
    if (bytes < 1024L) "$bytes B" else String.format("%.1f KB", bytes / 1024.0)

private fun memoryActorLabel(actor: String): String = when (actor) {
    "owner" -> "手动"
    "dreaming" -> "整理"
    else -> "AI"
}

private fun memoryReasonLabel(reason: String): String = when {
    reason == "ui-edit" -> "面板编辑前备份"
    reason == "ui-delete" -> "删除笔记前备份"
    reason == "pre-restore" -> "回滚前自动备份"
    reason == "pre-render" -> "对话前变更快照"
    reason == "pre-run" -> "记忆整理前备份"
    reason.startsWith("pre-dreaming-apply") -> "应用记忆整理前备份"
    else -> reason
}

private fun normalizeNewNotePath(raw: String): String {
    val trimmed = raw.trim().replace('\\', '/').trimStart('/')
    if (trimmed.isEmpty()) return ""
    val withPrefix = if ('/' in trimmed) trimmed else "notes/$trimmed"
    return if (withPrefix.endsWith(".md", ignoreCase = true)) withPrefix else "$withPrefix.md"
}

@Composable
fun MemoryScreen(vm: PikoViewModel, ui: PikoViewModel.UiState) {
    val scope = rememberCoroutineScope()
    var innerTab by remember { mutableStateOf(0) } // 0=文件, 1=工作记忆, 2=快照
    var overview by remember { mutableStateOf<MemoryOverviewResponse?>(null) }
    var loading by remember { mutableStateOf(true) }
    var errorText by remember { mutableStateOf<String?>(null) }

    var searchText by remember { mutableStateOf("") }
    var searchHits by remember { mutableStateOf<List<MemorySearchHitDto>>(emptyList()) }
    var searching by remember { mutableStateOf(false) }

    var openFilePath by remember { mutableStateOf<String?>(null) }
    var showCreateSheet by remember { mutableStateOf(false) }
    var confirmRestoreId by remember { mutableStateOf<String?>(null) }
    var restoringId by remember { mutableStateOf<String?>(null) }

    fun reload() {
        val client = vm.apiClient() ?: return
        scope.launch {
            loading = overview == null
            errorText = null
            try {
                overview = client.getMemoryOverview(30)
            } catch (e: Exception) {
                errorText = (e as? ApiException)?.message ?: "加载记忆库失败"
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(ui.baseUrl, ui.connection) {
        reload()
    }

    LaunchedEffect(searchText) {
        val q = searchText.trim()
        if (q.isEmpty()) {
            searchHits = emptyList()
            searching = false
            return@LaunchedEffect
        }
        delay(220)
        val client = vm.apiClient() ?: return@LaunchedEffect
        searching = true
        try {
            searchHits = client.searchMemory(q, 20).hits
        } catch (_: Exception) {
            searchHits = emptyList()
        } finally {
            searching = false
        }
    }

    Column(Modifier.fillMaxSize().background(Piko.stage)) {
        // Sub-header: summary + segmented tabs + actions
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            SegmentedCapsule(
                options = listOf("文件", "工作记忆", "快照"),
                selected = innerTab,
                onSelect = { innerTab = it },
            )
            Spacer(Modifier.weight(1f))
            Surface(
                shape = RoundedCornerShape(10.dp),
                color = Piko.card,
                border = BorderStroke(1.dp, Piko.hairline),
                modifier = Modifier.clickable { showCreateSheet = true },
            ) {
                Row(
                    Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.Add, null, tint = Piko.foreground, modifier = Modifier.size(14.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("新建", color = Piko.foreground, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                }
            }
            Spacer(Modifier.width(6.dp))
            Box(
                Modifier
                    .size(30.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { reload() },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Outlined.Refresh, "刷新", tint = Piko.textMuted, modifier = Modifier.size(16.dp))
            }
        }

        val data = overview
        if (loading && data == null) {
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) {
                CircularProgressIndicator(strokeWidth = 2.dp, color = Piko.foreground, modifier = Modifier.size(22.dp))
            }
        } else if (errorText != null && data == null) {
            Column(
                Modifier.weight(1f).fillMaxWidth().padding(24.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(errorText ?: "加载失败", color = Piko.textMuted, fontSize = 13.sp)
                Spacer(Modifier.height(10.dp))
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = Piko.card,
                    border = BorderStroke(1.dp, Piko.hairline),
                    modifier = Modifier.clickable { reload() },
                ) {
                    Text("重试", color = Piko.foreground, fontSize = 12.sp, modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp))
                }
            }
        } else if (data != null && !data.enabled) {
            Box(Modifier.weight(1f).fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Text("服务端未启用长期记忆目录", color = Piko.textMuted, fontSize = 13.sp)
            }
        } else if (data != null) {
            Column(
                Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 14.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                // Token budget summary pill
                data.coreRender?.let { render ->
                    val pct = if (data.coreTokens > 0) ((render.estimatedTokens * 100) / data.coreTokens).coerceIn(0, 100) else 0
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = Piko.card,
                        border = BorderStroke(1.dp, Piko.hairline),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("核心索引 MEMORY.md", color = Piko.foreground, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            Spacer(Modifier.weight(1f))
                            Text(
                                "~${render.estimatedTokens} / ${data.coreTokens} tokens ($pct%)",
                                color = if (render.truncatedFiles.isNotEmpty()) Piko.warning else Piko.textMuted,
                                fontSize = 11.sp,
                            )
                        }
                    }
                }

                when (innerTab) {
                    0 -> {
                        // Search bar
                        OutlinedTextField(
                            value = searchText,
                            onValueChange = { searchText = it },
                            placeholder = { Text("搜索记忆内容…", fontSize = 13.sp, color = Piko.textMuted) },
                            leadingIcon = { Icon(Icons.Outlined.Search, null, tint = Piko.textMuted, modifier = Modifier.size(16.dp)) },
                            trailingIcon = if (searchText.isNotEmpty()) {
                                {
                                    Icon(
                                        Icons.Outlined.Close,
                                        "清除",
                                        tint = Piko.textMuted,
                                        modifier = Modifier.size(16.dp).clickable { searchText = "" },
                                    )
                                }
                            } else null,
                            singleLine = true,
                            textStyle = TextStyle(color = Piko.foreground, fontSize = 13.sp),
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                focusedBorderColor = Piko.foreground.copy(alpha = 0.35f),
                                unfocusedBorderColor = Piko.hairline,
                                focusedContainerColor = Piko.card,
                                unfocusedContainerColor = Piko.card,
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )

                        if (searchText.trim().isNotEmpty()) {
                            if (searching) {
                                Text("搜索中…", color = Piko.textMuted, fontSize = 12.sp, modifier = Modifier.padding(8.dp))
                            } else if (searchHits.isEmpty()) {
                                Text("没有匹配「${searchText.trim()}」的记忆", color = Piko.textMuted, fontSize = 12.sp, modifier = Modifier.padding(8.dp))
                            } else {
                                searchHits.forEach { hit ->
                                    MemorySearchHitCard(hit) { openFilePath = hit.path }
                                }
                            }
                        } else {
                            data.files.forEach { file ->
                                MemoryFileCard(file) { openFilePath = file.path }
                            }
                        }
                    }

                    1 -> WorkingMemorySection(data.working)

                    else -> SnapshotsSection(
                        snapshots = data.snapshots,
                        confirmId = confirmRestoreId,
                        restoringId = restoringId,
                        onConfirmRequest = { confirmRestoreId = it },
                        onCancelConfirm = { confirmRestoreId = null },
                        onRestore = { id ->
                            val client = vm.apiClient() ?: return@SnapshotsSection
                            scope.launch {
                                restoringId = id
                                try {
                                    val res = client.restoreMemorySnapshot(id)
                                    confirmRestoreId = null
                                    vm.toast("已回滚快照（恢复 ${res.files} 份文件）")
                                    reload()
                                } catch (e: Exception) {
                                    vm.toast((e as? ApiException)?.message ?: "回滚失败")
                                } finally {
                                    restoringId = null
                                }
                            }
                        },
                    )
                }

                Spacer(Modifier.height(24.dp))
            }
        }
    }

    // File viewer / editor sheet
    openFilePath?.let { path ->
        MemoryFileEditorSheet(
            path = path,
            vm = vm,
            onDismiss = { openFilePath = null },
            onMutated = { deleted ->
                if (deleted) openFilePath = null
                reload()
            },
        )
    }

    // Create new note sheet
    if (showCreateSheet) {
        CreateNoteSheet(
            vm = vm,
            onDismiss = { showCreateSheet = false },
            onCreated = { createdPath ->
                showCreateSheet = false
                reload()
                openFilePath = createdPath
            },
        )
    }
}

@Composable
private fun MemoryFileCard(file: MemoryFileEntryDto, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = Piko.card,
        border = BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(Icons.Outlined.Description, null, tint = Piko.textMuted, modifier = Modifier.size(15.dp))
                Spacer(Modifier.width(7.dp))
                Text(
                    text = if (file.isCore) "MEMORY.md" else file.path.removePrefix("notes/"),
                    color = Piko.foreground,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (file.isCore) {
                    Box(
                        Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .background(Piko.selected)
                            .padding(horizontal = 6.dp, vertical = 2.dp),
                    ) {
                        Text("核心", color = Piko.foreground, fontSize = 10.sp, fontWeight = FontWeight.Medium)
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    file.path,
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                Text(
                    "${formatMemoryBytes(file.bytes)} · ${formatMemoryTime(file.updatedAt)}",
                    color = Piko.textMuted,
                    fontSize = 11.sp,
                )
            }
        }
    }
}

@Composable
private fun MemorySearchHitCard(hit: MemorySearchHitDto, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = Piko.card,
        border = BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(hit.path, color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                Text("${hit.hits} 处匹配", color = Piko.textMuted, fontSize = 11.sp)
            }
            Spacer(Modifier.height(4.dp))
            Text(hit.snippet, color = Piko.textMuted, fontSize = 12.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
private fun WorkingMemorySection(working: MemoryWorkingStateDto?) {
    if (working == null) {
        Text("暂无工作记忆记录", color = Piko.textMuted, fontSize = 13.sp, modifier = Modifier.padding(8.dp))
        return
    }
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = Piko.card,
        border = BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("当前追踪目标", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                Text("rev.${working.revision}", color = Piko.textMuted, fontSize = 11.sp)
            }
            if (working.task.status != "active") {
                Text("暂无进行中的长期目标", color = Piko.textMuted, fontSize = 12.sp)
            } else {
                Text(working.task.goal.orEmpty(), color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                working.task.scope?.takeIf { it.isNotBlank() }?.let {
                    Text("范围：$it", color = Piko.textMuted, fontSize = 12.sp)
                }
                working.task.nextStep?.takeIf { it.isNotBlank() }?.let {
                    Text("下一步：$it", color = Piko.textMuted, fontSize = 12.sp)
                }
                working.task.progress.forEach { item ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            Modifier
                                .size(6.dp)
                                .clip(CircleShape)
                                .background(
                                    when (item.status) {
                                        "done" -> Piko.online
                                        "blocked" -> Piko.destructive
                                        else -> Piko.warning
                                    }
                                ),
                        )
                        Spacer(Modifier.width(7.dp))
                        Text(item.text, color = Piko.textMuted, fontSize = 12.sp)
                    }
                }
            }
        }
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = Piko.card,
        border = BorderStroke(1.dp, Piko.hairline),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("工作偏好", color = Piko.foreground, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                Text("${working.preferences.size} 条", color = Piko.textMuted, fontSize = 11.sp)
            }
            if (working.preferences.isEmpty()) {
                Text("暂无已记录的对话偏好", color = Piko.textMuted, fontSize = 12.sp)
            } else {
                working.preferences.forEach { pref ->
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(Piko.stage)
                            .border(1.dp, Piko.hairline, RoundedCornerShape(10.dp))
                            .padding(10.dp),
                    ) {
                        Text(pref.text, color = Piko.foreground, fontSize = 12.sp)
                        Spacer(Modifier.height(2.dp))
                        Text("作用域：${pref.scope}", color = Piko.textMuted, fontSize = 11.sp)
                    }
                }
            }
        }
    }
}

@Composable
private fun SnapshotsSection(
    snapshots: List<MemorySnapshotDto>,
    confirmId: String?,
    restoringId: String?,
    onConfirmRequest: (String) -> Unit,
    onCancelConfirm: () -> Unit,
    onRestore: (String) -> Unit,
) {
    if (snapshots.isEmpty()) {
        Text("暂无历史快照", color = Piko.textMuted, fontSize = 13.sp, modifier = Modifier.padding(8.dp))
        return
    }
    snapshots.forEach { snap ->
        val confirming = confirmId == snap.id
        val busy = restoringId == snap.id
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = Piko.card,
            border = BorderStroke(1.dp, Piko.hairline),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                Modifier.padding(14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(Piko.selected)
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        ) {
                            Text(memoryActorLabel(snap.actor), color = Piko.foreground, fontSize = 10.sp, fontWeight = FontWeight.Medium)
                        }
                        Spacer(Modifier.width(6.dp))
                        Text(
                            memoryReasonLabel(snap.reason),
                            color = Piko.foreground,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Spacer(Modifier.height(4.dp))
                    Text(
                        "${formatMemoryTime(snap.at)} · ${snap.files} 份文件",
                        color = Piko.textMuted,
                        fontSize = 11.sp,
                    )
                }
                Spacer(Modifier.width(8.dp))
                if (confirming) {
                    Surface(
                        shape = RoundedCornerShape(8.dp),
                        color = Piko.destructive,
                        modifier = Modifier.clickable(enabled = !busy) { onRestore(snap.id) },
                    ) {
                        Text(
                            if (busy) "回滚中…" else "确认回滚",
                            color = Piko.stage,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                        )
                    }
                    Spacer(Modifier.width(4.dp))
                    Icon(
                        Icons.Outlined.Close,
                        "取消",
                        tint = Piko.textMuted,
                        modifier = Modifier.size(18.dp).clickable(enabled = !busy) { onCancelConfirm() },
                    )
                } else {
                    Row(
                        Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { onConfirmRequest(snap.id) }
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Outlined.Restore, null, tint = Piko.textMuted, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("回滚", color = Piko.textMuted, fontSize = 12.sp)
                    }
                }
            }
        }
    }
}

@Composable
private fun MemoryFileEditorSheet(
    path: String,
    vm: PikoViewModel,
    onDismiss: () -> Unit,
    onMutated: (deleted: Boolean) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var loading by remember(path) { mutableStateOf(true) }
    var draft by remember(path) { mutableStateOf("") }
    var saved by remember(path) { mutableStateOf("") }
    var editMode by remember(path) { mutableStateOf(false) }
    var saving by remember(path) { mutableStateOf(false) }
    var confirmDelete by remember(path) { mutableStateOf(false) }

    LaunchedEffect(path) {
        val client = vm.apiClient() ?: return@LaunchedEffect
        loading = true
        try {
            val res = client.readMemoryFile(path)
            draft = res.content
            saved = res.content
        } catch (e: Exception) {
            vm.toast((e as? ApiException)?.message ?: "读取文件失败")
            onDismiss()
        } finally {
            loading = false
        }
    }

    val dirty = draft != saved

    PikoBottomSheet(onDismissRequest = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
        ) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    path,
                    color = Piko.foreground,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                SegmentedCapsule(
                    options = listOf("预览", "编辑"),
                    selected = if (editMode) 1 else 0,
                    onSelect = { editMode = it == 1 },
                )
            }

            Spacer(Modifier.height(10.dp))

            Row(
                Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (editMode) {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = if (dirty && !saving) Piko.foreground else Piko.selected,
                        modifier = Modifier.clickable(enabled = dirty && !saving) {
                            val client = vm.apiClient() ?: return@clickable
                            scope.launch {
                                saving = true
                                try {
                                    val res = client.writeMemoryFile(path, draft)
                                    saved = res.file.content
                                    draft = res.file.content
                                    vm.toast("已保存 $path")
                                    onMutated(false)
                                } catch (e: Exception) {
                                    vm.toast((e as? ApiException)?.message ?: "保存失败")
                                } finally {
                                    saving = false
                                }
                            }
                        },
                    ) {
                        Text(
                            if (saving) "保存中…" else if (dirty) "保存修改" else "已保存",
                            color = if (dirty && !saving) Piko.stage else Piko.textMuted,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                if (path != "MEMORY.md") {
                    if (confirmDelete) {
                        Surface(
                            shape = RoundedCornerShape(8.dp),
                            color = Piko.destructive,
                            modifier = Modifier.clickable(enabled = !saving) {
                                val client = vm.apiClient() ?: return@clickable
                                scope.launch {
                                    saving = true
                                    try {
                                        client.deleteMemoryFile(path)
                                        vm.toast("已删除 $path（可在快照恢复）")
                                        onMutated(true)
                                    } catch (e: Exception) {
                                        vm.toast((e as? ApiException)?.message ?: "删除失败")
                                    } finally {
                                        saving = false
                                    }
                                }
                            },
                        ) {
                            Text(
                                "确认删除",
                                color = Piko.stage,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                            )
                        }
                    } else {
                        Icon(
                            Icons.Outlined.Delete,
                            "删除",
                            tint = Piko.textMuted,
                            modifier = Modifier.size(18.dp).clickable { confirmDelete = true },
                        )
                    }
                }
            }

            Spacer(Modifier.height(12.dp))

            if (loading) {
                Box(Modifier.fillMaxWidth().height(200.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(strokeWidth = 2.dp, color = Piko.foreground, modifier = Modifier.size(22.dp))
                }
            } else if (editMode) {
                OutlinedTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    textStyle = TextStyle(
                        color = Piko.foreground,
                        fontSize = 13.sp,
                        fontFamily = FontFamily.Monospace,
                        lineHeight = 20.sp,
                    ),
                    shape = RoundedCornerShape(12.dp),
                    colors = OutlinedTextFieldDefaults.colors(
                        focusedBorderColor = Piko.foreground.copy(alpha = 0.35f),
                        unfocusedBorderColor = Piko.hairline,
                        focusedContainerColor = Piko.card,
                        unfocusedContainerColor = Piko.card,
                    ),
                    modifier = Modifier.fillMaxWidth().heightIn(min = 260.dp, max = 460.dp),
                )
            } else {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 180.dp, max = 480.dp)
                        .verticalScroll(rememberScrollState()),
                ) {
                    if (draft.isBlank()) {
                        Text("这份记忆文件目前为空", color = Piko.textMuted, fontSize = 13.sp)
                    } else {
                        MarkdownView(text = draft, modifier = Modifier.fillMaxWidth())
                    }
                }
            }
        }
    }
}

@Composable
private fun CreateNoteSheet(
    vm: PikoViewModel,
    onDismiss: () -> Unit,
    onCreated: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var name by remember { mutableStateOf("") }
    var creating by remember { mutableStateOf(false) }

    PikoBottomSheet(onDismissRequest = onDismiss) {
        Column(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("新建记忆笔记", color = Piko.foreground, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
            Text("默认保存在 notes/ 目录下，自动补全 .md 后缀。", color = Piko.textMuted, fontSize = 12.sp)
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                placeholder = { Text("例如 projects.md", fontSize = 13.sp, color = Piko.textMuted) },
                singleLine = true,
                textStyle = TextStyle(color = Piko.foreground, fontSize = 13.sp),
                shape = RoundedCornerShape(12.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedBorderColor = Piko.foreground.copy(alpha = 0.35f),
                    unfocusedBorderColor = Piko.hairline,
                    focusedContainerColor = Piko.card,
                    unfocusedContainerColor = Piko.card,
                ),
                modifier = Modifier.fillMaxWidth(),
            )
            Surface(
                shape = RoundedCornerShape(12.dp),
                color = if (name.isNotBlank() && !creating) Piko.foreground else Piko.selected,
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable(enabled = name.isNotBlank() && !creating) {
                        val target = normalizeNewNotePath(name)
                        val client = vm.apiClient() ?: return@clickable
                        if (target.isEmpty()) return@clickable
                        scope.launch {
                            creating = true
                            try {
                                val title = target.removePrefix("notes/").removeSuffix(".md")
                                val res = client.writeMemoryFile(target, "# $title\n\n")
                                vm.toast("已创建 ${res.file.path}")
                                onCreated(res.file.path)
                            } catch (e: Exception) {
                                vm.toast((e as? ApiException)?.message ?: "创建失败")
                            } finally {
                                creating = false
                            }
                        }
                    },
            ) {
                Box(Modifier.padding(vertical = 11.dp), contentAlignment = Alignment.Center) {
                    Text(
                        if (creating) "创建中…" else "创建笔记",
                        color = if (name.isNotBlank() && !creating) Piko.stage else Piko.textMuted,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }
    }
}
