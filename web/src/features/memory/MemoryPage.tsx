import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  Brain,
  Check,
  Clock,
  Eye,
  FileText,
  History,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "sonner";
import {
  deleteMemoryFile,
  getMemoryOverview,
  readMemoryFile,
  restoreMemorySnapshot,
  searchMemory,
  writeMemoryFile,
  type MemoryActor,
  type MemoryFileEntry,
  type MemorySnapshot,
  type WorkingState,
} from "@/api/memory";
import { Markdown } from "@/features/chat/Markdown";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

type LeftTab = "files" | "working" | "snapshots";
type EditorMode = "preview" | "edit";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function actorLabel(actor: MemoryActor): string {
  if (actor === "owner") return "手动";
  if (actor === "dreaming") return "整理";
  return "AI";
}

function reasonLabel(reason: string): string {
  if (reason === "ui-edit") return "面板编辑前备份";
  if (reason === "ui-delete") return "删除笔记前备份";
  if (reason === "pre-restore") return "回滚前自动备份";
  if (reason === "pre-render") return "对话前变更快照";
  if (reason === "pre-run") return "记忆整理前备份";
  if (reason.startsWith("pre-dreaming-apply")) return "应用记忆整理前备份";
  return reason;
}

function displayTitle(path: string): string {
  if (path === "MEMORY.md") return "MEMORY.md";
  return path.replace(/^notes\//, "");
}

function normalizeNewNotePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!trimmed) return "";
  const withPrefix = trimmed.includes("/") ? trimmed : `notes/${trimmed}`;
  return withPrefix.toLowerCase().endsWith(".md") ? withPrefix : `${withPrefix}.md`;
}

function WorkingMemoryPanel({ working }: { working: WorkingState | null }) {
  if (!working) {
    return (
      <div className="rounded-xl border border-dashed border-hairline p-4 text-xs text-muted-foreground">
        当前还没有记录工作记忆。
      </div>
    );
  }
  const task = working.task;
  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-hairline bg-card p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">当前追踪目标</span>
          <span className="text-[11px] text-muted-foreground">rev.{working.revision}</span>
        </div>
        {task.status === "none" ? (
          <p className="mt-2 text-xs text-muted-foreground">暂无进行中的长期目标</p>
        ) : (
          <div className="mt-2 space-y-2 text-xs">
            <p className="font-medium text-foreground">{task.goal}</p>
            {task.scope && (
              <p className="text-muted-foreground">范围：{task.scope}</p>
            )}
            {task.nextStep && (
              <p className="text-muted-foreground">下一步：{task.nextStep}</p>
            )}
            {task.constraints.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-muted-foreground">约束</div>
                <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
                  {task.constraints.map((c, idx) => (
                    <li key={idx}>{c}</li>
                  ))}
                </ul>
              </div>
            )}
            {task.progress.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-muted-foreground">进度</div>
                <ul className="space-y-1">
                  {task.progress.map((item) => (
                    <li key={item.id} className="flex items-start gap-1.5 text-muted-foreground">
                      <span
                        className={cn(
                          "mt-1 size-1.5 shrink-0 rounded-full",
                          item.status === "done"
                            ? "bg-online"
                            : item.status === "blocked"
                              ? "bg-destructive"
                              : "bg-warning",
                        )}
                      />
                      <span>{item.text}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="rounded-xl border border-hairline bg-card p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">工作偏好</span>
          <span className="text-[11px] text-muted-foreground">{working.preferences.length} 条</span>
        </div>
        {working.preferences.length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">暂无已记录的对话偏好</p>
        ) : (
          <ul className="mt-2 space-y-2">
            {working.preferences.map((pref) => (
              <li
                key={pref.id}
                className="rounded-lg border border-hairline/70 bg-stage px-2.5 py-2 text-xs"
              >
                <p className="text-foreground">{pref.text}</p>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  作用域：{pref.scope}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function SnapshotsPanel({
  snapshots,
  confirmId,
  restoringId,
  onRequestConfirm,
  onCancelConfirm,
  onRestore,
}: {
  snapshots: MemorySnapshot[];
  confirmId: string | null;
  restoringId: string | null;
  onRequestConfirm: (id: string) => void;
  onCancelConfirm: () => void;
  onRestore: (id: string) => void;
}) {
  if (snapshots.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-hairline p-4 text-xs text-muted-foreground">
        还没有历史快照。每次修改记忆前系统都会自动留存一份可恢复快照。
      </div>
    );
  }
  return (
    <div className="space-y-2">
      {snapshots.map((snap) => {
        const confirming = confirmId === snap.id;
        const busy = restoringId === snap.id;
        return (
          <div
            key={snap.id}
            className="rounded-xl border border-hairline bg-card p-3 transition-colors"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="rounded-md bg-selected px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                    {actorLabel(snap.actor)}
                  </span>
                  <span className="truncate text-xs font-medium text-foreground">
                    {reasonLabel(snap.reason)}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="size-3" />
                    {formatTime(snap.at)}
                  </span>
                  <span>{snap.files} 份文件</span>
                </div>
              </div>
              {confirming ? (
                <div className="flex shrink-0 items-center gap-1">
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-7 px-2 text-[11px]"
                    disabled={busy}
                    onClick={() => onRestore(snap.id)}
                  >
                    {busy ? <Spinner className="size-3" /> : "确认回滚"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 w-7 p-0"
                    disabled={busy}
                    onClick={onCancelConfirm}
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                  onClick={() => onRequestConfirm(snap.id)}
                >
                  <RotateCcw className="size-3" />
                  回滚
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function MemoryPage() {
  const queryClient = useQueryClient();
  const [leftTab, setLeftTab] = useState<LeftTab>("files");
  const [selectedPath, setSelectedPath] = useState<string>("MEMORY.md");
  const [mobileShowEditor, setMobileShowEditor] = useState(false);
  const [mode, setMode] = useState<EditorMode>("preview");
  const [draft, setDraft] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [searchText, setSearchText] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [creatingNote, setCreatingNote] = useState(false);
  const [newNoteName, setNewNoteName] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchText.trim()), 220);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const overviewQuery = useQuery({
    queryKey: ["memory", "overview"],
    queryFn: () => getMemoryOverview(30),
    refetchOnWindowFocus: false,
  });

  const fileQuery = useQuery({
    queryKey: ["memory", "file", selectedPath],
    queryFn: () => readMemoryFile(selectedPath),
    enabled: overviewQuery.data?.enabled === true && selectedPath !== "",
    refetchOnWindowFocus: false,
  });

  const searchQuery = useQuery({
    queryKey: ["memory", "search", debouncedQuery],
    queryFn: () => searchMemory(debouncedQuery, 20),
    enabled: overviewQuery.data?.enabled === true && debouncedQuery.length > 0,
  });

  useEffect(() => {
    if (fileQuery.data && fileQuery.data.path === selectedPath) {
      setDraft(fileQuery.data.content);
      setSavedContent(fileQuery.data.content);
      setConfirmDelete(false);
    }
  }, [fileQuery.data, selectedPath]);

  const dirty = draft !== savedContent;

  const saveMutation = useMutation({
    mutationFn: ({ path, content }: { path: string; content: string }) =>
      writeMemoryFile(path, content),
    onSuccess: (res) => {
      setSavedContent(res.file.content);
      setDraft(res.file.content);
      void queryClient.invalidateQueries({ queryKey: ["memory", "overview"] });
      queryClient.setQueryData(["memory", "file", res.file.path], res.file);
      toast.success(`已保存 ${res.file.path}`);
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : "保存失败");
    },
  });

  const createMutation = useMutation({
    mutationFn: (path: string) => {
      const title = path.replace(/^notes\//, "").replace(/\.md$/i, "");
      return writeMemoryFile(path, `# ${title}\n\n`);
    },
    onSuccess: (res) => {
      setCreatingNote(false);
      setNewNoteName("");
      setSelectedPath(res.file.path);
      setMode("edit");
      setMobileShowEditor(true);
      void queryClient.invalidateQueries({ queryKey: ["memory", "overview"] });
      queryClient.setQueryData(["memory", "file", res.file.path], res.file);
      toast.success(`已创建 ${res.file.path}`);
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : "创建失败");
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (path: string) => deleteMemoryFile(path),
    onSuccess: (res) => {
      setConfirmDelete(false);
      setSelectedPath("MEMORY.md");
      setMobileShowEditor(false);
      void queryClient.invalidateQueries({ queryKey: ["memory"] });
      toast.success(`已删除 ${res.path}（可在历史快照恢复）`);
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : "删除失败");
    },
  });

  const restoreMutation = useMutation({
    mutationFn: (id: string) => restoreMemorySnapshot(id),
    onSuccess: (res) => {
      setConfirmRestoreId(null);
      void queryClient.invalidateQueries({ queryKey: ["memory"] });
      toast.success(`已回滚至历史快照（共恢复 ${res.files} 份文件）`);
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : "回滚失败");
    },
  });

  const handleSave = useCallback(() => {
    if (!selectedPath || !dirty || saveMutation.isPending) return;
    saveMutation.mutate({ path: selectedPath, content: draft });
  }, [dirty, draft, saveMutation, selectedPath]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (mode === "edit" && dirty) {
          event.preventDefault();
          handleSave();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [dirty, handleSave, mode]);

  const overview = overviewQuery.data;
  const files: MemoryFileEntry[] = overview?.files ?? [];
  const selectedMeta = useMemo(
    () => files.find((f) => f.path === selectedPath) ?? null,
    [files, selectedPath],
  );

  const tokenPercent = useMemo(() => {
    if (!overview?.coreRender || overview.coreTokens <= 0) return 0;
    return Math.min(100, Math.round((overview.coreRender.estimatedTokens / overview.coreTokens) * 100));
  }, [overview]);

  const selectFile = (path: string) => {
    if (dirty && !window.confirm("当前文件有未保存修改，确定切换吗？")) return;
    setSelectedPath(path);
    setMobileShowEditor(true);
    setConfirmDelete(false);
  };

  const handleCreateSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const target = normalizeNewNotePath(newNoteName);
    if (!target) return;
    createMutation.mutate(target);
  };

  if (overviewQuery.isLoading) {
    return (
      <div className="flex h-full items-center justify-center bg-stage text-sm text-muted-foreground">
        <Spinner className="mr-2 size-4" />
        正在加载记忆库…
      </div>
    );
  }

  if (overviewQuery.isError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-stage p-6 text-center">
        <p className="text-sm text-muted-foreground">
          加载记忆库失败：{overviewQuery.error instanceof Error ? overviewQuery.error.message : "未知错误"}
        </p>
        <Button variant="outline" size="sm" onClick={() => void overviewQuery.refetch()}>
          重试
        </Button>
      </div>
    );
  }

  if (overview && !overview.enabled) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 bg-stage p-6 text-center">
        <Brain className="size-8 text-muted-foreground/60" />
        <h2 className="text-sm font-semibold text-foreground">长期记忆未启用</h2>
        <p className="max-w-sm text-xs text-muted-foreground">
          当前服务端关闭了持久记忆目录（`MEMORY_FS_ENABLED=0`），启用后即可在此查看和编辑 Piko 记住的内容。
        </p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-stage">
      {/* Top header */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-3 md:px-6">
        <div className="flex items-center gap-2.5">
          <Brain className="size-4 text-foreground" />
          <h1 className="text-[15px] font-semibold tracking-tight text-foreground">记忆</h1>
          <span className="rounded-full bg-selected px-2 py-0.5 text-[11px] text-muted-foreground">
            {files.length} 份文件
          </span>
          {overview?.coreRender && (
            <span
              className={cn(
                "hidden rounded-full px-2 py-0.5 text-[11px] sm:inline-flex",
                overview.coreRender.truncatedFiles.length > 0
                  ? "bg-warning/15 text-warning"
                  : "bg-selected text-muted-foreground",
              )}
              title={`核心索引 MEMORY.md 约占 ${overview.coreRender.estimatedTokens} / ${overview.coreTokens} tokens`}
            >
              核心索引 ~{overview.coreRender.estimatedTokens} / {overview.coreTokens} tokens ({tokenPercent}%)
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 text-xs"
            onClick={() => {
              setLeftTab("files");
              setCreatingNote((v) => !v);
            }}
          >
            <Plus className="size-3.5" />
            新建笔记
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className="h-8 w-8 p-0 text-muted-foreground"
            onClick={() => {
              void queryClient.invalidateQueries({ queryKey: ["memory"] });
            }}
            title="刷新"
          >
            <RefreshCw className={cn("size-3.5", overviewQuery.isFetching && "animate-spin")} />
          </Button>
        </div>
      </header>

      {/* Main split workspace */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left pane: files / working / snapshots */}
        <aside
          className={cn(
            "flex h-full w-full shrink-0 flex-col border-r border-hairline bg-shell/40 md:w-80 lg:w-96",
            mobileShowEditor ? "hidden md:flex" : "flex",
          )}
        >
          {/* Left segmented tabs */}
          <div className="flex shrink-0 items-center gap-1 border-b border-hairline p-2.5">
            {(
              [
                { key: "files", label: "文件", icon: FileText, count: files.length },
                { key: "working", label: "工作记忆", icon: Sparkles, count: overview?.working?.preferences.length ?? 0 },
                { key: "snapshots", label: "快照", icon: History, count: overview?.snapshots.length ?? 0 },
              ] as const
            ).map((tab) => {
              const Icon = tab.icon;
              const active = leftTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setLeftTab(tab.key)}
                  className={cn(
                    "flex flex-1 items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-colors",
                    active
                      ? "bg-selected text-foreground"
                      : "text-muted-foreground hover:bg-selected/50 hover:text-foreground",
                  )}
                >
                  <Icon className="size-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          {leftTab === "files" && (
            <div className="shrink-0 space-y-2 border-b border-hairline p-2.5">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="搜索记忆内容…"
                  className="h-8 w-full rounded-lg border border-hairline bg-stage pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground/30 focus:outline-none"
                />
                {searchText && (
                  <button
                    type="button"
                    onClick={() => setSearchText("")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>

              {creatingNote && (
                <form onSubmit={handleCreateSubmit} className="flex items-center gap-1.5">
                  <input
                    type="text"
                    autoFocus
                    value={newNoteName}
                    onChange={(e) => setNewNoteName(e.target.value)}
                    placeholder="笔记名，如 projects.md"
                    className="h-8 flex-1 rounded-lg border border-hairline bg-stage px-2.5 text-xs text-foreground placeholder:text-muted-foreground focus:border-foreground/30 focus:outline-none"
                  />
                  <Button
                    type="submit"
                    size="sm"
                    className="h-8 px-2.5 text-xs"
                    disabled={!newNoteName.trim() || createMutation.isPending}
                  >
                    {createMutation.isPending ? <Spinner className="size-3" /> : <Check className="size-3.5" />}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-8 w-8 p-0"
                    onClick={() => {
                      setCreatingNote(false);
                      setNewNoteName("");
                    }}
                  >
                    <X className="size-3.5" />
                  </Button>
                </form>
              )}
            </div>
          )}

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
            {leftTab === "files" && debouncedQuery.length > 0 ? (
              searchQuery.isLoading ? (
                <div className="flex items-center justify-center py-8 text-xs text-muted-foreground">
                  <Spinner className="mr-2 size-3.5" />
                  搜索中…
                </div>
              ) : (searchQuery.data?.hits.length ?? 0) === 0 ? (
                <div className="rounded-xl border border-dashed border-hairline p-4 text-center text-xs text-muted-foreground">
                  没有匹配「{debouncedQuery}」的记忆
                </div>
              ) : (
                <div className="space-y-1.5">
                  {searchQuery.data!.hits.map((hit) => (
                    <button
                      key={hit.path}
                      type="button"
                      onClick={() => selectFile(hit.path)}
                      className={cn(
                        "w-full rounded-xl border p-2.5 text-left transition-colors",
                        selectedPath === hit.path
                          ? "border-foreground/20 bg-selected"
                          : "border-hairline bg-card hover:bg-selected/60",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium text-foreground">
                          {hit.path}
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {hit.hits} 处
                        </span>
                      </div>
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
                        {hit.snippet}
                      </p>
                    </button>
                  ))}
                </div>
              )
            ) : leftTab === "files" ? (
              <div className="space-y-1.5">
                {files.map((item) => {
                  const active = selectedPath === item.path;
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => selectFile(item.path)}
                      className={cn(
                        "w-full rounded-xl border px-3 py-2.5 text-left transition-colors",
                        active
                          ? "border-foreground/20 bg-selected"
                          : "border-transparent bg-card/70 hover:border-hairline hover:bg-selected/50",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                          <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate">{displayTitle(item.path)}</span>
                        </span>
                        {item.isCore && (
                          <span className="shrink-0 rounded-md bg-foreground/10 px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                            核心
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
                        <span className="truncate">{item.path}</span>
                        <span className="shrink-0">
                          {formatBytes(item.bytes)} · {formatTime(item.updatedAt)}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : leftTab === "working" ? (
              <WorkingMemoryPanel working={overview?.working ?? null} />
            ) : (
              <SnapshotsPanel
                snapshots={overview?.snapshots ?? []}
                confirmId={confirmRestoreId}
                restoringId={restoreMutation.isPending ? confirmRestoreId : null}
                onRequestConfirm={(id) => setConfirmRestoreId(id)}
                onCancelConfirm={() => setConfirmRestoreId(null)}
                onRestore={(id) => restoreMutation.mutate(id)}
              />
            )}
          </div>
        </aside>

        {/* Right pane: viewer / editor */}
        <section
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col bg-stage",
            mobileShowEditor ? "flex" : "hidden md:flex",
          )}
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-hairline px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                className="h-7 w-7 p-0 md:hidden"
                onClick={() => setMobileShowEditor(false)}
              >
                <ArrowLeft className="size-4" />
              </Button>
              <span className="truncate font-mono text-xs font-medium text-foreground">
                {selectedPath}
              </span>
              {selectedMeta?.isCore && (
                <span className="rounded-md bg-selected px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  每轮自动注入上下文
                </span>
              )}
              {dirty && (
                <span className="inline-flex items-center gap-1 text-[11px] text-warning">
                  <span className="size-1.5 rounded-full bg-warning" />
                  未保存
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <div className="inline-flex rounded-lg border border-hairline bg-shell p-0.5">
                <button
                  type="button"
                  onClick={() => setMode("preview")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                    mode === "preview"
                      ? "bg-selected text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Eye className="size-3" />
                  预览
                </button>
                <button
                  type="button"
                  onClick={() => setMode("edit")}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors",
                    mode === "edit"
                      ? "bg-selected text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Pencil className="size-3" />
                  编辑
                </button>
              </div>

              {mode === "edit" && (
                <Button
                  size="sm"
                  className="h-7 gap-1 px-2.5 text-xs"
                  disabled={!dirty || saveMutation.isPending}
                  onClick={handleSave}
                >
                  {saveMutation.isPending ? (
                    <Spinner className="size-3" />
                  ) : (
                    <Save className="size-3" />
                  )}
                  保存
                </Button>
              )}

              {selectedPath !== "MEMORY.md" && (
                confirmDelete ? (
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      variant="destructive"
                      className="h-7 px-2 text-xs"
                      disabled={deleteMutation.isPending}
                      onClick={() => deleteMutation.mutate(selectedPath)}
                    >
                      确认删除
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 w-7 p-0"
                      onClick={() => setConfirmDelete(false)}
                    >
                      <X className="size-3.5" />
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 w-7 p-0 text-muted-foreground hover:text-destructive"
                    onClick={() => setConfirmDelete(true)}
                    title="删除笔记"
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                )
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {fileQuery.isLoading ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                <Spinner className="mr-2 size-4" />
                加载文件内容…
              </div>
            ) : fileQuery.isError ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-xs text-muted-foreground">
                <p>无法读取 {selectedPath}</p>
                <Button size="sm" variant="outline" onClick={() => void fileQuery.refetch()}>
                  重试
                </Button>
              </div>
            ) : mode === "edit" ? (
              <textarea
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                spellCheck={false}
                placeholder="使用 Markdown 记录希望 Piko 长期记住的信息…"
                className="h-full w-full resize-none bg-stage p-5 font-mono text-[13px] leading-relaxed text-foreground focus:outline-none"
              />
            ) : draft.trim() === "" ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                <p className="text-xs text-muted-foreground">这份记忆文件目前为空</p>
                <Button size="sm" variant="outline" onClick={() => setMode("edit")}>
                  开始编写
                </Button>
              </div>
            ) : (
              <div className="mx-auto max-w-3xl px-5 py-5 md:px-8">
                <Markdown text={draft} />
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
