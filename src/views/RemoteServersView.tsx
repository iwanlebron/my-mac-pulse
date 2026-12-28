import React, { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Download,
  Edit3,
  Eye,
  EyeOff,
  File as FileIcon,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Home,
  KeyRound,
  Link2,
  Loader2,
  Plug,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Server,
  Terminal as TerminalIcon,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useI18n } from "../i18n";
import {
  ConnectionInfo,
  RemoteServer,
  RemoteServersSnapshot,
  ServerAuthType,
  ServerGroup,
  SftpDirListing,
  SftpEntry,
  SftpFilePreview,
  SftpTransferProgressEvent,
} from "../types";
import { formatBytes } from "../utils/format";
import { SshTerminal } from "../components/SshTerminal";

type WorkspaceTab = "tree" | "terminal" | "split";

const GROUP_COLORS = [
  { key: "blue", dot: "bg-[var(--mac-accent)]" },
  { key: "green", dot: "bg-[var(--mac-green-bar)]" },
  { key: "orange", dot: "bg-[var(--mac-orange-bar)]" },
  { key: "purple", dot: "bg-[var(--mac-purple-bar)]" },
  { key: "red", dot: "bg-[var(--mac-red-bar)]" },
  { key: "teal", dot: "bg-[var(--mac-teal-bar)]" },
];

function getGroupDotClass(color?: string | null): string {
  return GROUP_COLORS.find((c) => c.key === color)?.dot ?? "bg-[var(--mac-accent)]";
}

function getParentPath(path: string): string {
  if (!path || path === "/") return "/";
  const clean = path.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx <= 0) return "/";
  return clean.slice(0, idx);
}

function joinRemotePath(dir: string, name: string): string {
  const cleanDir = dir.replace(/\/+$/, "");
  const cleanName = name.replace(/^\/+/, "");
  return cleanDir ? `${cleanDir}/${cleanName}` : `/${cleanName}`;
}

function isCodeFile(name: string): boolean {
  return /\.(ts|tsx|js|jsx|json|rs|go|py|sh|zsh|bash|yml|yaml|toml|ini|conf|cfg|env|sql|html|css|xml|md|txt|log|dockerfile|gitignore)$/i.test(
    name
  );
}

export const RemoteServersView: React.FC = () => {
  const { t } = useI18n();

  const [groups, setGroups] = useState<ServerGroup[]>([]);
  const [servers, setServers] = useState<RemoteServer[]>([]);
  const [connectedIds, setConnectedIds] = useState<string[]>([]);
  const [connInfoMap, setConnInfoMap] = useState<Record<string, ConnectionInfo>>({});
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);

  const [selectedServerId, setSelectedServerId] = useState<string | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState("");
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("tree");
  const [terminalPanesByServer, setTerminalPanesByServer] = useState<Record<string, string[]>>({});
  const [terminalSplitDir, setTerminalSplitDir] = useState<"horizontal" | "vertical">("horizontal");

  // SFTP File Tree state (per active server)
  const [rootPath, setRootPath] = useState<string>("/");
  const [pathInput, setPathInput] = useState<string>("/");
  const [dirCache, setDirCache] = useState<Record<string, SftpEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [showHidden, setShowHidden] = useState(false);
  const [selectedEntryPath, setSelectedEntryPath] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<SftpFilePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  // SFTP Transfer progress
  const [transfer, setTransfer] = useState<SftpTransferProgressEvent | null>(null);

  // Toast notifications
  const [toast, setToast] = useState<{ kind: "error" | "ok"; text: string } | null>(null);

  // Modals
  const [serverModal, setServerModal] = useState<{
    open: boolean;
    editing: RemoteServer | null;
  }>({ open: false, editing: null });
  const [groupModal, setGroupModal] = useState<{
    open: boolean;
    editing: ServerGroup | null;
  }>({ open: false, editing: null });
  const [promptModal, setPromptModal] = useState<{
    open: boolean;
    kind: "mkdir" | "rename";
    targetPath: string;
    initialValue: string;
  } | null>(null);

  const showToast = useCallback((kind: "error" | "ok", text: string) => {
    setToast({ kind, text });
    window.setTimeout(() => {
      setToast((prev) => (prev?.text === text ? null : prev));
    }, 3500);
  }, []);

  const applySnapshot = useCallback((snap: RemoteServersSnapshot) => {
    setGroups([...snap.groups].sort((a, b) => a.order - b.order));
    setServers(snap.servers);
    setConnectedIds(snap.connected_ids);
    setSelectedServerId((prev) => {
      if (prev && snap.servers.some((s) => s.id === prev)) return prev;
      return snap.servers[0]?.id ?? null;
    });
  }, []);

  const refreshState = useCallback(async () => {
    try {
      const snap = await invoke<RemoteServersSnapshot>("get_remote_servers_state");
      applySnapshot(snap);
    } catch (err) {
      showToast("error", String(err));
    }
  }, [applySnapshot, showToast]);

  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    detail: string;
    confirmLabel?: string;
    destructive?: boolean;
    onConfirm: () => Promise<void>;
  } | null>(null);

  useEffect(() => {
    refreshState();
  }, [refreshState]);

  const selectedServer = useMemo(
    () => servers.find((s) => s.id === selectedServerId) ?? null,
    [servers, selectedServerId]
  );

  const isSelectedConnected = Boolean(
    selectedServer && connectedIds.includes(selectedServer.id)
  );

  const loadDirectory = useCallback(
    async (serverId: string, path: string, setAsRoot = false) => {
      setLoadingDirs((prev) => ({ ...prev, [path]: true }));
      try {
        const res = await invoke<SftpDirListing>("sftp_list_dir", { serverId, path });
        setDirCache((prev) => ({ ...prev, [res.path]: res.entries }));
        if (setAsRoot) {
          setRootPath(res.path);
          setPathInput(res.path);
          setExpandedDirs({ [res.path]: true });
        }
        return res;
      } catch (err) {
        showToast("error", String(err));
        return null;
      } finally {
        setLoadingDirs((prev) => {
          const next = { ...prev };
          delete next[path];
          return next;
        });
      }
    },
    [showToast]
  );

  // When switching selected server or opening file tree, load root if connected
  useEffect(() => {
    setConnectError(null);
    setDirCache({});
    setExpandedDirs({});
    setSelectedEntryPath(null);
    setFilePreview(null);
    if (!selectedServer) return;
    if (connectedIds.includes(selectedServer.id) && workspaceTab !== "terminal") {
      const initial =
        connInfoMap[selectedServer.id]?.initial_path ||
        selectedServer.default_remote_path ||
        "~";
      void loadDirectory(selectedServer.id, initial, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedServerId]);

  useEffect(() => {
    if (!selectedServer || workspaceTab === "terminal") return;
    if (!connectedIds.includes(selectedServer.id)) return;
    if (Object.keys(dirCache).length > 0) return;
    const initial =
      connInfoMap[selectedServer.id]?.initial_path ||
      selectedServer.default_remote_path ||
      "~";
    void loadDirectory(selectedServer.id, initial, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceTab]);

  // Listen for SFTP transfer progress
  useEffect(() => {
    const unlisten = listen<SftpTransferProgressEvent>("ssh://transfer-progress", (ev) => {
      setTransfer(ev.payload);
      if (ev.payload.done) {
        window.setTimeout(() => {
          setTransfer((prev) =>
            prev?.transfer_id === ev.payload.transfer_id ? null : prev
          );
        }, 2500);
      }
    });
    return () => {
      unlisten.then((off) => off()).catch(() => {});
    };
  }, []);

  // Native Tauri drag-and-drop for SFTP upload
  useEffect(() => {
    if (!selectedServer || !isSelectedConnected || workspaceTab === "terminal") return;

    const unlistenEnter = listen("tauri://drag-enter", () => setIsDraggingOver(true));
    const unlistenLeave = listen("tauri://drag-leave", () => setIsDraggingOver(false));
    const unlistenDrop = listen<{ paths: string[] }>("tauri://drag-drop", async (ev) => {
      setIsDraggingOver(false);
      const paths = ev.payload?.paths ?? [];
      if (!paths.length || !selectedServer) return;
      try {
        const count = await invoke<number>("sftp_upload_files", {
          serverId: selectedServer.id,
          localPaths: paths,
          remoteDir: rootPath,
        });
        if (count > 0) {
          showToast("ok", `${t("上传完成")} (${count})`);
          loadDirectory(selectedServer.id, rootPath, false);
        }
      } catch (err) {
        showToast("error", String(err));
      }
    });

    return () => {
      setIsDraggingOver(false);
      unlistenEnter.then((off) => off()).catch(() => {});
      unlistenLeave.then((off) => off()).catch(() => {});
      unlistenDrop.then((off) => off()).catch(() => {});
    };
  }, [selectedServer, isSelectedConnected, workspaceTab, rootPath, loadDirectory, showToast, t]);

  const handleConnect = async (server: RemoteServer, confirmedFingerprint?: string) => {
    setSelectedServerId(server.id);
    setConnectingId(server.id);
    setConnectError(null);
    try {
      const info = await invoke<ConnectionInfo>("connect_remote_server", {
        serverId: server.id,
        confirmedFingerprint,
      });
      setConnInfoMap((prev) => ({ ...prev, [server.id]: info }));
      setConnectedIds((prev) => (prev.includes(server.id) ? prev : [...prev, server.id]));
      setTerminalPanesByServer((prev) =>
        prev[server.id]?.length ? prev : { ...prev, [server.id]: [`pane-${Date.now()}`] }
      );
      setConnectingId(null);
      setDirCache({});
      setFilePreview(null);
      void loadDirectory(server.id, info.initial_path, true);
    } catch (err) {
      const errText = String(err);
      const unknown = /^SSH_UNKNOWN_HOST (SHA256:[A-Za-z0-9+/=]+)$/.exec(errText);
      if (unknown && !confirmedFingerprint) {
        const fingerprint = unknown[1];
        setConfirmDialog({
          title: t("首次连接，请核对服务器指纹。确认信任并保存吗？"),
          detail: `${server.host}:${server.port}\n${fingerprint}`,
          confirmLabel: t("信任并连接"),
          destructive: false,
          onConfirm: async () => {
            await handleConnect(server, fingerprint);
          },
        });
        return;
      }
      setConnectError(errText);
      showToast("error", errText);
    } finally {
      setConnectingId(null);
    }
  };

  const handleDisconnect = async (serverId: string) => {
    try {
      await invoke("disconnect_remote_server", { serverId });
      setConnectedIds((prev) => prev.filter((id) => id !== serverId));
      setTerminalPanesByServer((prev) => {
        const next = { ...prev };
        delete next[serverId];
        return next;
      });
      if (selectedServerId === serverId) {
        setDirCache({});
        setExpandedDirs({});
        setFilePreview(null);
      }
    } catch (err) {
      showToast("error", String(err));
    }
  };

  const handleImportSshConfig = async () => {
    try {
      const count = await invoke<number>("import_ssh_config");
      await refreshState();
      if (count > 0) {
        showToast("ok", `${t("已导入")} ${count} ${t("台服务器")}`);
      } else {
        showToast("ok", t("未发现可导入的新主机"));
      }
    } catch (err) {
      showToast("error", String(err));
    }
  };

  const handleDeleteServer = (server: RemoteServer) => {
    setConfirmDialog({
      title: t("确定要删除该服务器配置吗？"),
      detail: server.name,
      onConfirm: async () => {
        try {
          const snap = await invoke<RemoteServersSnapshot>("delete_remote_server", {
            serverId: server.id,
          });
          applySnapshot(snap);
        } catch (err) {
          showToast("error", String(err));
        }
      },
    });
  };

  const handleDeleteGroup = (group: ServerGroup) => {
    setConfirmDialog({
      title: t("确定要删除该分组吗？组内服务器将移至默认分组。"),
      detail: group.name,
      onConfirm: async () => {
        try {
          const snap = await invoke<RemoteServersSnapshot>("delete_server_group", {
            groupId: group.id,
          });
          applySnapshot(snap);
        } catch (err) {
          showToast("error", String(err));
        }
      },
    });
  };

  const handleToggleDir = async (entry: SftpEntry) => {
    if (!selectedServer) return;
    const isExpanded = Boolean(expandedDirs[entry.path]);
    if (isExpanded) {
      setExpandedDirs((prev) => ({ ...prev, [entry.path]: false }));
      return;
    }
    setExpandedDirs((prev) => ({ ...prev, [entry.path]: true }));
    if (!dirCache[entry.path]) {
      await loadDirectory(selectedServer.id, entry.path, false);
    }
  };

  const handleSelectFile = async (entry: SftpEntry) => {
    if (!selectedServer) return;
    setSelectedEntryPath(entry.path);
    setPreviewLoading(true);
    try {
      const preview = await invoke<SftpFilePreview>("sftp_read_file_preview", {
        serverId: selectedServer.id,
        path: entry.path,
      });
      setFilePreview(preview);
    } catch (err) {
      showToast("error", String(err));
      setFilePreview(null);
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleUploadToDir = async (targetDir: string) => {
    if (!selectedServer) return;
    try {
      const localPaths = await invoke<string[]>("pick_local_files", {
        multiple: true,
        prompt: `${t("上传文件")} → ${targetDir}`,
      });
      if (!localPaths.length) return;
      const count = await invoke<number>("sftp_upload_files", {
        serverId: selectedServer.id,
        localPaths,
        remoteDir: targetDir,
      });
      if (count > 0) {
        showToast("ok", `${t("上传完成")} (${count})`);
        await loadDirectory(selectedServer.id, targetDir, false);
      }
    } catch (err) {
      showToast("error", String(err));
    }
  };

  const handleDownloadFile = async (remotePath: string) => {
    if (!selectedServer) return;
    try {
      const savedPath = await invoke<string>("sftp_download_file", {
        serverId: selectedServer.id,
        remotePath,
      });
      showToast("ok", `${t("已下载到:")} ${savedPath}`);
    } catch (err) {
      showToast("error", String(err));
    }
  };

  const handleDeleteRemoteEntry = (entry: SftpEntry) => {
    if (!selectedServer) return;
    const serverId = selectedServer.id;
    setConfirmDialog({
      title: t("确定要删除远程项吗？"),
      detail: entry.path,
      onConfirm: async () => {
        try {
          await invoke("sftp_delete_entry", {
            serverId,
            path: entry.path,
            isDir: entry.is_dir,
          });
          if (filePreview?.path === entry.path) {
            setFilePreview(null);
          }
          const parent = getParentPath(entry.path);
          await loadDirectory(serverId, parent, false);
        } catch (err) {
          showToast("error", String(err));
        }
      },
    });
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1500);
    } catch {
      // ignore
    }
  };

  const filteredServers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.username.toLowerCase().includes(q)
    );
  }, [servers, searchQuery]);

  const serversByGroup = useMemo(() => {
    const map = new Map<string, RemoteServer[]>();
    for (const g of groups) map.set(g.id, []);
    for (const s of filteredServers) {
      const bucket = map.get(s.group_id) ?? map.get(groups[0]?.id ?? "");
      if (bucket) bucket.push(s);
    }
    return map;
  }, [groups, filteredServers]);

  const renderTreeEntries = (parentPath: string, depth: number): React.ReactNode => {
    const entries = (dirCache[parentPath] ?? []).filter(
      (e) => showHidden || !e.name.startsWith(".")
    );
    if (entries.length === 0) {
      if (depth === 0 && !loadingDirs[parentPath]) {
        return (
          <div className="py-10 text-center text-[12px] text-[var(--mac-text-tertiary)]">
            {t("目录为空")}
          </div>
        );
      }
      return null;
    }

    return entries.map((entry) => {
      const expanded = Boolean(expandedDirs[entry.path]);
      const loading = Boolean(loadingDirs[entry.path]);
      const selected = selectedEntryPath === entry.path;

      return (
        <div key={entry.path}>
          <div
            onClick={() => (entry.is_dir ? handleToggleDir(entry) : handleSelectFile(entry))}
            onDoubleClick={() => {
              if (entry.is_dir && selectedServer) {
                loadDirectory(selectedServer.id, entry.path, true);
              }
            }}
            style={{ paddingLeft: `${depth * 16 + 8}px` }}
            className={`group flex items-center gap-1.5 pr-2 py-1 rounded-md text-[12px] cursor-pointer transition ${
              selected
                ? "bg-[var(--mac-accent-soft)] text-[var(--mac-accent)]"
                : "text-[var(--mac-text)] hover:bg-[var(--mac-hover)]"
            }`}
          >
            {/* Chevron */}
            <span className="w-4 h-4 flex items-center justify-center shrink-0 text-[var(--mac-text-tertiary)]">
              {entry.is_dir ? (
                loading ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : expanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )
              ) : null}
            </span>

            {/* File / Folder Icon */}
            <span className="shrink-0">
              {entry.is_dir ? (
                expanded ? (
                  <FolderOpen className="w-3.5 h-3.5 text-[var(--mac-accent)]" />
                ) : (
                  <Folder className="w-3.5 h-3.5 text-[var(--mac-accent)]" />
                )
              ) : isCodeFile(entry.name) ? (
                <FileCode className="w-3.5 h-3.5 text-[var(--mac-teal-bar)]" />
              ) : (
                <FileIcon className="w-3.5 h-3.5 text-[var(--mac-text-tertiary)]" />
              )}
            </span>

            {/* Name */}
            <span className="truncate flex-1 font-medium">
              {entry.name}
              {entry.is_symlink && (
                <Link2 className="inline w-3 h-3 ml-1 text-[var(--mac-text-tertiary)]" />
              )}
            </span>

            {/* Hover quick actions */}
            <div
              className="hidden group-hover:flex items-center gap-0.5 shrink-0"
              onClick={(e) => e.stopPropagation()}
            >
              {entry.is_dir ? (
                <button
                  title={t("上传到此目录")}
                  onClick={() => handleUploadToDir(entry.path)}
                  className="p-1 rounded hover:bg-[var(--mac-btn-hover)] text-[var(--mac-text-secondary)] hover:text-[var(--mac-accent)] cursor-pointer"
                >
                  <Upload className="w-3 h-3" />
                </button>
              ) : (
                <button
                  title={t("下载到本地")}
                  onClick={() => handleDownloadFile(entry.path)}
                  className="p-1 rounded hover:bg-[var(--mac-btn-hover)] text-[var(--mac-text-secondary)] hover:text-[var(--mac-accent)] cursor-pointer"
                >
                  <Download className="w-3 h-3" />
                </button>
              )}
              <button
                title={t("复制路径")}
                onClick={() => handleCopyText(entry.path, entry.path)}
                className="p-1 rounded hover:bg-[var(--mac-btn-hover)] text-[var(--mac-text-secondary)] hover:text-[var(--mac-text)] cursor-pointer"
              >
                {copiedKey === entry.path ? (
                  <Check className="w-3 h-3 text-[var(--mac-green)]" />
                ) : (
                  <Copy className="w-3 h-3" />
                )}
              </button>
              <button
                title={t("重命名")}
                onClick={() =>
                  setPromptModal({
                    open: true,
                    kind: "rename",
                    targetPath: entry.path,
                    initialValue: entry.name,
                  })
                }
                className="p-1 rounded hover:bg-[var(--mac-btn-hover)] text-[var(--mac-text-secondary)] hover:text-[var(--mac-text)] cursor-pointer"
              >
                <Edit3 className="w-3 h-3" />
              </button>
              <button
                title={t("删除")}
                onClick={() => handleDeleteRemoteEntry(entry)}
                className="p-1 rounded hover:bg-[var(--mac-red-soft)] text-[var(--mac-text-secondary)] hover:text-[var(--mac-red)] cursor-pointer"
              >
                <Trash2 className="w-3 h-3" />
              </button>
            </div>

            {/* Size & Permissions */}
            <span className="group-hover:hidden text-[11px] text-[var(--mac-text-tertiary)] tabular-nums shrink-0 w-16 text-right">
              {entry.is_dir ? "" : formatBytes(entry.size)}
            </span>
            <span className="group-hover:hidden hidden xl:inline text-[10px] font-mono text-[var(--mac-text-tertiary)] shrink-0 w-20 text-right">
              {entry.permissions}
            </span>
          </div>

          {entry.is_dir && expanded && (
            <div>{renderTreeEntries(entry.path, depth + 1)}</div>
          )}
        </div>
      );
    });
  };

  const breadcrumbs = useMemo(() => {
    const parts = rootPath.split("/").filter(Boolean);
    const items: Array<{ label: string; path: string }> = [{ label: "/", path: "/" }];
    let acc = "";
    for (const part of parts) {
      acc += `/${part}`;
      items.push({ label: part, path: acc });
    }
    return items;
  }, [rootPath]);

  const activeConnInfo = selectedServer ? connInfoMap[selectedServer.id] : undefined;

  return (
    <div className="h-full min-h-[540px] flex flex-col gap-3">
      {/* Toast banner */}
      {toast && (
        <div
          className={`mac-banner shrink-0 ${
            toast.kind === "error" ? "mac-banner-error" : "mac-banner-success"
          }`}
        >
          <span className="truncate">{toast.text}</span>
          <button
            onClick={() => setToast(null)}
            className="ml-2 opacity-70 hover:opacity-100 cursor-pointer shrink-0"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Unified Native macOS Split View Container */}
      <div className="flex-1 min-h-0 mac-card flex overflow-hidden">
        {/* Left Pane: Master Host List */}
        <aside className="w-[248px] shrink-0 border-r border-[var(--mac-divider)] bg-[var(--mac-grouped)]/40 flex flex-col overflow-hidden">
          {/* Compact Search + Toolbar Actions */}
          <div className="p-2.5 border-b border-[var(--mac-divider)] flex items-center gap-1.5">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--mac-text-tertiary)] pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t("搜索服务器或地址…")}
                className="mac-input w-full pl-8 pr-6 py-1 text-[12px]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label={t("清空")}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--mac-text-tertiary)] hover:text-[var(--mac-text)] text-xs leading-none cursor-pointer"
                >
                  ×
                </button>
              )}
            </div>
            <button
              title={t("添加服务器")}
              aria-label={t("添加服务器")}
              onClick={() => setServerModal({ open: true, editing: null })}
              className="mac-btn-ghost p-1.5 shrink-0"
            >
              <Plus className="w-4 h-4" />
            </button>
            <button
              title={t("新建分组")}
              aria-label={t("新建分组")}
              onClick={() => setGroupModal({ open: true, editing: null })}
              className="mac-btn-ghost p-1.5 shrink-0"
            >
              <FolderPlus className="w-3.5 h-3.5" />
            </button>
            <button
              title={t("导入 SSH Config")}
              aria-label={t("导入 SSH Config")}
              onClick={handleImportSshConfig}
              className="mac-btn-ghost p-1.5 shrink-0"
            >
              <KeyRound className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Host Groups & Items */}
          <div className="flex-1 overflow-y-auto p-2 space-y-2.5">
            {servers.length === 0 ? (
              <div className="mac-empty-state !py-10 !px-3">
                <div className="mac-empty-icon !w-10 !h-10 !rounded-xl">
                  <Server className="w-5 h-5" />
                </div>
                <p className="text-[12px] font-medium text-[var(--mac-text-secondary)]">
                  {t("暂无服务器配置")}
                </p>
                <p className="text-[11px] text-[var(--mac-text-tertiary)] leading-relaxed mt-1">
                  {t("点击左上角「添加服务器」或导入 ~/.ssh/config 开始管理远程主机")}
                </p>
              </div>
            ) : (
              groups.map((group) => {
                const list = serversByGroup.get(group.id) ?? [];
                const collapsed = Boolean(collapsedGroups[group.id]);
                return (
                  <div key={group.id} className="space-y-0.5">
                    <div className="group flex items-center gap-1 px-1.5 py-1 rounded-[6px] hover:bg-[var(--mac-hover)] transition">
                      <button
                        onClick={() =>
                          setCollapsedGroups((prev) => ({
                            ...prev,
                            [group.id]: !prev[group.id],
                          }))
                        }
                        className="flex items-center gap-1.5 flex-1 min-w-0 text-left cursor-pointer"
                      >
                        {collapsed ? (
                          <ChevronRight className="w-3 h-3 text-[var(--mac-text-tertiary)] shrink-0" />
                        ) : (
                          <ChevronDown className="w-3 h-3 text-[var(--mac-text-tertiary)] shrink-0" />
                        )}
                        <span
                          className={`w-1.5 h-1.5 rounded-full shrink-0 ${getGroupDotClass(
                            group.color
                          )}`}
                        />
                        <span className="text-[11px] font-semibold text-[var(--mac-text-tertiary)] truncate">
                          {group.name}
                        </span>
                        <span className="text-[10.5px] text-[var(--mac-text-tertiary)]/75 tabular-nums">
                          {list.length}
                        </span>
                      </button>

                      <div className="hidden group-hover:flex items-center gap-0.5 shrink-0">
                        <button
                          title={t("重命名分组")}
                          onClick={() => setGroupModal({ open: true, editing: group })}
                          className="p-0.5 rounded hover:bg-[var(--mac-btn-hover)] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-text)] cursor-pointer"
                        >
                          <Edit3 className="w-3 h-3" />
                        </button>
                        {groups.length > 1 && (
                          <button
                            title={t("删除分组")}
                            onClick={() => handleDeleteGroup(group)}
                            className="p-0.5 rounded hover:bg-[var(--mac-red-soft)] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-red)] cursor-pointer"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        )}
                      </div>
                    </div>

                    {!collapsed &&
                      list.map((server) => {
                        const active = selectedServerId === server.id;
                        const connected = connectedIds.includes(server.id);
                        const connecting = connectingId === server.id;
                        const nameMatchesHost = server.name.trim() === server.host.trim();
                        const subtitle = nameMatchesHost
                          ? `${server.username} · :${server.port}`
                          : `${server.username}@${server.host}:${server.port}`;

                        return (
                          <div
                            key={server.id}
                            onClick={() => setSelectedServerId(server.id)}
                            onDoubleClick={() => {
                              if (!connected && !connecting) handleConnect(server);
                            }}
                            className={`group flex items-center gap-2.5 px-2.5 py-1.5 rounded-[7px] cursor-pointer transition-colors ${
                              active
                                ? "bg-[var(--mac-accent-soft)] text-[var(--mac-accent)]"
                                : "hover:bg-[var(--mac-hover)] text-[var(--mac-text)]"
                            }`}
                          >
                            <span
                              className={`w-6 h-6 rounded-[6px] shrink-0 flex items-center justify-center ${
                                connected
                                  ? "bg-[var(--mac-green-soft)] text-[var(--mac-green)]"
                                  : active
                                    ? "bg-[var(--mac-accent)]/15 text-[var(--mac-accent)]"
                                    : "bg-[var(--mac-hover)] text-[var(--mac-text-tertiary)]"
                              }`}
                            >
                              {connecting && !connected ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--mac-accent)]" />
                              ) : (
                                <TerminalIcon className="w-3.5 h-3.5" />
                              )}
                            </span>

                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`text-[12.5px] font-medium truncate ${
                                    active ? "text-[var(--mac-accent)]" : "text-[var(--mac-text)]"
                                  }`}
                                >
                                  {server.name}
                                </span>
                                {connected && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--mac-green-bar)] shrink-0" />
                                )}
                              </div>
                              <div className="text-[10.5px] text-[var(--mac-text-tertiary)] font-mono truncate">
                                {subtitle}
                              </div>
                            </div>

                            <div
                              className="hidden group-hover:flex items-center gap-0.5 shrink-0"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                title={t("编辑服务器")}
                                onClick={() => setServerModal({ open: true, editing: server })}
                                className="p-1 rounded-[5px] hover:bg-[var(--mac-btn-hover)] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-text)] cursor-pointer"
                              >
                                <Edit3 className="w-3 h-3" />
                              </button>
                              <button
                                title={t("删除服务器")}
                                onClick={() => handleDeleteServer(server)}
                                className="p-1 rounded-[5px] hover:bg-[var(--mac-red-soft)] text-[var(--mac-text-tertiary)] hover:text-[var(--mac-red)] cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                  </div>
                );
              })
            )}
          </div>

          {/* Subtle Footer Status */}
          <div className="px-3 py-2 border-t border-[var(--mac-divider)] flex items-center justify-between text-[11px] text-[var(--mac-text-tertiary)] tabular-nums">
            <span>
              {servers.length} {t("台服务器")}
            </span>
            {connectedIds.length > 0 && (
              <span className="inline-flex items-center gap-1 text-[var(--mac-green)] font-medium">
                <span className="w-1.5 h-1.5 rounded-full bg-[var(--mac-green-bar)]" />
                {connectedIds.length} {t("已连接")}
              </span>
            )}
          </div>
        </aside>

        {/* Right Pane: Detail Workspace */}
        <section className="flex-1 min-w-0 flex flex-col bg-[var(--mac-card)] overflow-hidden">
          {!selectedServer ? (
            <div className="flex-1 mac-empty-state gap-2">
              <div className="mac-empty-icon !w-12 !h-12 !rounded-2xl !bg-[var(--mac-accent-soft)] !text-[var(--mac-accent)]">
                <Server className="w-6 h-6" />
              </div>
              <h2 className="text-[15px] font-semibold text-[var(--mac-text)]">
                {t("选择一台服务器开始连接")}
              </h2>
              <p className="text-[12px] text-[var(--mac-text-tertiary)] max-w-sm">
                {t("支持 SSH 终端交互、SFTP 文件上传与远程文件树浏览")}
              </p>
              <div className="flex items-center gap-2 pt-3">
                <button
                  onClick={() => setServerModal({ open: true, editing: null })}
                  className="mac-btn-primary"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t("添加服务器")}</span>
                </button>
                <button onClick={handleImportSshConfig} className="mac-btn-secondary">
                  <KeyRound className="w-3.5 h-3.5" />
                  <span>{t("导入 SSH Config")}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Integrated Detail Toolbar */}
              <div className="px-4 py-2.5 border-b border-[var(--mac-divider)] flex flex-wrap items-center justify-between gap-2.5 shrink-0">
                <div className="flex items-center gap-2 min-w-0">
                  <h2 className="text-[13.5px] font-semibold text-[var(--mac-text)] truncate">
                    {selectedServer.name}
                  </h2>
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10.5px] font-medium shrink-0 ${
                      isSelectedConnected
                        ? "bg-[var(--mac-green-soft)] text-[var(--mac-green)]"
                        : "bg-[var(--mac-grouped)] text-[var(--mac-text-tertiary)]"
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        isSelectedConnected
                          ? "bg-[var(--mac-green-bar)]"
                          : "bg-[var(--mac-text-tertiary)]/70"
                      }`}
                    />
                    {isSelectedConnected ? t("已连接") : t("未连接")}
                  </span>
                  {isSelectedConnected && activeConnInfo && (
                    <span className="text-[11px] text-[var(--mac-text-tertiary)] tabular-nums shrink-0">
                      {activeConnInfo.latency_ms} ms
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {isSelectedConnected && (
                    <div className="mac-segmented mr-1">
                      <button
                        onClick={() => setWorkspaceTab("tree")}
                        className={`mac-segment-btn inline-flex items-center gap-1.5 ${
                          workspaceTab === "tree" ? "mac-segment-btn-active" : ""
                        }`}
                      >
                        <Folder className="w-3.5 h-3.5" />
                        <span>{t("文件树")}</span>
                      </button>
                      <button
                        onClick={() => setWorkspaceTab("terminal")}
                        className={`mac-segment-btn inline-flex items-center gap-1.5 ${
                          workspaceTab === "terminal" ? "mac-segment-btn-active" : ""
                        }`}
                      >
                        <TerminalIcon className="w-3.5 h-3.5" />
                        <span>{t("SSH 终端")}</span>
                      </button>
                      <button
                        onClick={() => setWorkspaceTab("split")}
                        className={`mac-segment-btn inline-flex items-center gap-1.5 ${
                          workspaceTab === "split" ? "mac-segment-btn-active" : ""
                        }`}
                      >
                        <Columns2 className="w-3.5 h-3.5" />
                        <span>{t("分屏")}</span>
                      </button>
                    </div>
                  )}

                  <button
                    title={t("编辑服务器")}
                    aria-label={t("编辑服务器")}
                    onClick={() => setServerModal({ open: true, editing: selectedServer })}
                    className="mac-btn-ghost p-1.5"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>

                  {isSelectedConnected && (
                    <button
                      onClick={() => handleDisconnect(selectedServer.id)}
                      className="mac-btn-destructive-soft py-1 px-2.5 text-[11.5px]"
                    >
                      <Plug className="w-3.5 h-3.5" />
                      <span>{t("断开")}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Active SFTP Transfer Bar */}
              {transfer && transfer.server_id === selectedServer.id && (
                <div className="px-4 py-2 border-b border-[var(--mac-divider)] bg-[var(--mac-grouped)]/40 flex items-center gap-3 shrink-0">
                  <div className="shrink-0 text-[var(--mac-accent)]">
                    {transfer.direction === "upload" ? (
                      <Upload className="w-4 h-4" />
                    ) : (
                      <Download className="w-4 h-4" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between text-[11.5px] mb-1">
                      <span className="truncate font-medium">
                        {transfer.done
                          ? transfer.direction === "upload"
                            ? t("上传完成")
                            : t("下载完成")
                          : transfer.direction === "upload"
                          ? t("正在上传")
                          : t("正在下载")}
                        : {transfer.file_name}
                      </span>
                      <span className="text-[var(--mac-text-tertiary)] tabular-nums shrink-0 ml-2">
                        {formatBytes(transfer.transferred_bytes)} /{" "}
                        {formatBytes(transfer.total_bytes)}
                      </span>
                    </div>
                    <div className="h-1.5 rounded-full bg-[var(--mac-track)] overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all ${
                          transfer.error
                            ? "bg-[var(--mac-red-bar)]"
                            : transfer.done
                            ? "bg-[var(--mac-green-bar)]"
                            : "bg-[var(--mac-accent)]"
                        }`}
                        style={{
                          width: `${
                            transfer.total_bytes > 0
                              ? Math.min(
                                  100,
                                  Math.round(
                                    (transfer.transferred_bytes / transfer.total_bytes) * 100
                                  )
                                )
                              : transfer.done
                              ? 100
                              : 30
                          }%`,
                        }}
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Workspace Body */}
              {!isSelectedConnected ? (
                <div className="flex-1 flex items-center justify-center p-6 overflow-y-auto">
                  <div className="w-full max-w-md space-y-5">
                    {/* Host Identity */}
                    <div className="flex flex-col items-center text-center gap-2">
                      <div className="w-12 h-12 rounded-2xl bg-[var(--mac-accent-soft)] text-[var(--mac-accent)] flex items-center justify-center">
                        <Server className="w-6 h-6" />
                      </div>
                      <div className="space-y-0.5 max-w-full">
                        <h3 className="text-[16px] font-semibold tracking-tight text-[var(--mac-text)] truncate">
                          {selectedServer.name}
                        </h3>
                        {selectedServer.note && (
                          <p className="text-[12px] text-[var(--mac-text-secondary)]">
                            {selectedServer.note}
                          </p>
                        )}
                      </div>
                    </div>

                    {/* Structured macOS Grouped Info Card */}
                    <div className="mac-subcard divide-y divide-[var(--mac-divider)] overflow-hidden text-[12px]">
                      <div className="flex items-center justify-between px-3.5 py-2.5">
                        <span className="text-[var(--mac-text-secondary)]">{t("主机地址")}</span>
                        <span className="font-mono font-medium text-[var(--mac-text)] tabular-nums select-text">
                          {selectedServer.host}:{selectedServer.port}
                        </span>
                      </div>
                      <div className="flex items-center justify-between px-3.5 py-2.5">
                        <span className="text-[var(--mac-text-secondary)]">{t("用户名")}</span>
                        <span className="font-mono font-medium text-[var(--mac-text)] select-text">
                          {selectedServer.username}
                        </span>
                      </div>
                      <div className="flex items-center justify-between px-3.5 py-2.5">
                        <span className="text-[var(--mac-text-secondary)]">{t("认证方式")}</span>
                        <div className="flex items-center gap-1.5">
                          <span className="text-[var(--mac-text)] font-medium">
                            {selectedServer.auth_type === "key"
                              ? t("私钥文件")
                              : selectedServer.auth_type === "agent"
                                ? t("SSH Agent")
                                : t("密码")}
                          </span>
                          {selectedServer.credential_id && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10.5px] font-medium bg-[var(--mac-green-soft)] text-[var(--mac-green)]">
                              <KeyRound className="w-2.5 h-2.5" />
                              {t("已存入钥匙串")}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center justify-between gap-3 px-3.5 py-2">
                        <code className="font-mono text-[11px] text-[var(--mac-text-secondary)] truncate select-text">
                          ssh {selectedServer.username}@{selectedServer.host} -p {selectedServer.port}
                        </code>
                        <button
                          type="button"
                          onClick={() =>
                            handleCopyText(
                              "ssh-cmd",
                              `ssh ${selectedServer.username}@${selectedServer.host} -p ${selectedServer.port}`
                            )
                          }
                          title={t("复制")}
                          className="mac-btn-ghost p-1 shrink-0"
                        >
                          {copiedKey === "ssh-cmd" ? (
                            <Check className="w-3.5 h-3.5 text-[var(--mac-green)]" />
                          ) : (
                            <Copy className="w-3.5 h-3.5" />
                          )}
                        </button>
                      </div>
                    </div>

                    {/* Primary + Secondary Actions (Single Primary Accent Button) */}
                    <div className="flex items-center justify-center gap-2.5">
                      <button
                        disabled={connectingId === selectedServer.id}
                        onClick={() => handleConnect(selectedServer)}
                        className="mac-btn-primary px-5 py-2"
                      >
                        {connectingId === selectedServer.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <PlugZap className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {connectingId === selectedServer.id ? t("连接中…") : t("立即连接")}
                        </span>
                      </button>
                    </div>

                    {connectError && (
                      <div className="px-3.5 py-2.5 rounded-lg bg-[var(--mac-red-soft)] text-[var(--mac-red)] text-[12px] leading-relaxed break-all select-text">
                        {connectError}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div
                  className={`flex-1 min-h-0 flex ${
                    workspaceTab === "split" ? "flex-col lg:flex-row" : ""
                  }`}
                >
                  {/* SFTP File Tree + Preview */}
                  {(workspaceTab === "tree" || workspaceTab === "split") && (
                    <div
                      className={`relative flex-1 min-w-0 min-h-0 flex ${
                        workspaceTab === "split"
                          ? "border-b lg:border-b-0 lg:border-r border-[var(--mac-divider)]"
                          : ""
                      } ${isDraggingOver ? "ring-2 ring-inset ring-[var(--mac-accent)]" : ""}`}
                    >
                      {/* Drag overlay */}
                      {isDraggingOver && (
                        <div className="absolute inset-0 z-20 bg-[var(--mac-accent-soft)] backdrop-blur-xs border-2 border-dashed border-[var(--mac-accent)] flex flex-col items-center justify-center gap-2 pointer-events-none">
                          <Upload className="w-8 h-8 text-[var(--mac-accent)]" />
                          <span className="text-[13px] font-semibold text-[var(--mac-accent)]">
                            {t("拖放本地文件到此处通过 SFTP 上传")}
                          </span>
                          <span className="text-[11px] font-mono text-[var(--mac-text-secondary)]">
                            → {rootPath}
                          </span>
                        </div>
                      )}

                      {/* Integrated Tree Pane */}
                      <div className="flex-1 min-w-0 flex flex-col overflow-hidden">
                        {/* Path & SFTP Toolbar */}
                        <div className="px-3 py-2 border-b border-[var(--mac-divider)] space-y-1.5 bg-[var(--mac-grouped)]/25">
                          <div className="flex items-center gap-1">
                            <button
                              title={t("主目录")}
                              onClick={() =>
                                loadDirectory(
                                  selectedServer.id,
                                  activeConnInfo?.home_path || "~",
                                  true
                                )
                              }
                              className="mac-btn-ghost p-1.5"
                            >
                              <Home className="w-3.5 h-3.5" />
                            </button>
                            <button
                              title={t("根目录")}
                              onClick={() => loadDirectory(selectedServer.id, "/", true)}
                              className="mac-btn-ghost p-1.5"
                            >
                              <HardDrive className="w-3.5 h-3.5" />
                            </button>
                            <button
                              title={t("返回上级")}
                              onClick={() =>
                                loadDirectory(
                                  selectedServer.id,
                                  getParentPath(rootPath),
                                  true
                                )
                              }
                              className="mac-btn-ghost p-1.5"
                            >
                              <ArrowUp className="w-3.5 h-3.5" />
                            </button>

                            <form
                              className="flex-1 min-w-0 mx-1"
                              onSubmit={(e) => {
                                e.preventDefault();
                                if (pathInput.trim()) {
                                  loadDirectory(selectedServer.id, pathInput.trim(), true);
                                }
                              }}
                            >
                              <input
                                type="text"
                                value={pathInput}
                                onChange={(e) => setPathInput(e.target.value)}
                                className="mac-input w-full px-2.5 py-1 font-mono text-[11.5px]"
                              />
                            </form>

                            <button
                              title={t("刷新目录")}
                              onClick={() => loadDirectory(selectedServer.id, rootPath, false)}
                              className="mac-btn-ghost p-1.5"
                            >
                              <RefreshCw
                                className={`w-3.5 h-3.5 ${
                                  loadingDirs[rootPath] ? "animate-spin" : ""
                                }`}
                              />
                            </button>
                            <button
                              title={showHidden ? t("隐藏点文件") : t("显示隐藏文件")}
                              onClick={() => setShowHidden((v) => !v)}
                              className={`mac-btn-ghost p-1.5 ${
                                showHidden ? "!text-[var(--mac-accent)]" : ""
                              }`}
                            >
                              {showHidden ? (
                                <Eye className="w-3.5 h-3.5" />
                              ) : (
                                <EyeOff className="w-3.5 h-3.5" />
                              )}
                            </button>
                            <button
                              title={t("新建目录")}
                              onClick={() =>
                                setPromptModal({
                                  open: true,
                                  kind: "mkdir",
                                  targetPath: rootPath,
                                  initialValue: "",
                                })
                              }
                              className="mac-btn-ghost p-1.5"
                            >
                              <FolderPlus className="w-3.5 h-3.5" />
                            </button>
                            <button
                              onClick={() => handleUploadToDir(rootPath)}
                              className="mac-btn-primary py-1 px-2.5 text-[11.5px] ml-1"
                            >
                              <Upload className="w-3.5 h-3.5" />
                              <span>{t("上传文件")}</span>
                            </button>
                          </div>

                          {/* Breadcrumbs */}
                          <div className="flex items-center gap-1 overflow-x-auto text-[11px] text-[var(--mac-text-tertiary)] px-1">
                            {breadcrumbs.map((bc, idx) => (
                              <React.Fragment key={bc.path}>
                                {idx > 0 && <span>/</span>}
                                <button
                                  onClick={() =>
                                    loadDirectory(selectedServer.id, bc.path, true)
                                  }
                                  className="hover:text-[var(--mac-accent)] transition shrink-0 cursor-pointer"
                                >
                                  {bc.label}
                                </button>
                              </React.Fragment>
                            ))}
                          </div>
                        </div>

                        {/* Tree Content */}
                        <div className="flex-1 overflow-y-auto p-2">
                          {renderTreeEntries(rootPath, 0)}
                        </div>

                        {/* Subtle drag hint footer */}
                        <div className="px-3 py-1.5 border-t border-[var(--mac-divider)] text-[11px] text-[var(--mac-text-tertiary)] flex items-center justify-between">
                          <span>{t("拖放本地文件到此处通过 SFTP 上传")}</span>
                          <span className="tabular-nums">
                            {(dirCache[rootPath] ?? []).length} {t("项")}
                          </span>
                        </div>
                      </div>

                      {/* File Preview Drawer (only in tree mode when file selected) */}
                      {workspaceTab === "tree" && (filePreview || previewLoading) && (
                        <div className="w-[42%] min-w-[300px] shrink-0 border-l border-[var(--mac-divider)] flex flex-col overflow-hidden bg-[var(--mac-grouped)]/20">
                          <div className="px-3 py-2 border-b border-[var(--mac-divider)] flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <FileText className="w-3.5 h-3.5 text-[var(--mac-accent)] shrink-0" />
                              <span className="text-[12px] font-semibold truncate">
                                {filePreview
                                  ? filePreview.path.split("/").pop()
                                  : t("文件预览")}
                              </span>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              {filePreview && !filePreview.is_binary && (
                                <button
                                  title={t("复制内容")}
                                  onClick={() =>
                                    handleCopyText("preview-content", filePreview.content)
                                  }
                                  className="mac-btn-secondary px-2 py-1 text-[11px]"
                                >
                                  {copiedKey === "preview-content" ? (
                                    <Check className="w-3 h-3 text-[var(--mac-green)]" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                </button>
                              )}
                              {filePreview && (
                                <button
                                  title={t("下载到本地")}
                                  onClick={() => handleDownloadFile(filePreview.path)}
                                  className="mac-btn-secondary px-2 py-1 text-[11px]"
                                >
                                  <Download className="w-3 h-3" />
                                </button>
                              )}
                              <button
                                onClick={() => setFilePreview(null)}
                                className="p-1 rounded hover:bg-[var(--mac-hover)] text-[var(--mac-text-tertiary)] cursor-pointer"
                              >
                                <X className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          {previewLoading ? (
                            <div className="flex-1 flex items-center justify-center">
                              <Loader2 className="w-5 h-5 animate-spin text-[var(--mac-accent)]" />
                            </div>
                          ) : filePreview ? (
                            <>
                              <div className="px-3 py-1.5 border-b border-[var(--mac-divider)] bg-[var(--mac-grouped)]/50 text-[10.5px] font-mono text-[var(--mac-text-tertiary)] flex items-center justify-between gap-2">
                                <span className="truncate">{filePreview.path}</span>
                                <span className="shrink-0 tabular-nums">
                                  {formatBytes(filePreview.size_bytes)}
                                </span>
                              </div>
                              {filePreview.is_binary ? (
                                <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-2">
                                  <FileIcon className="w-8 h-8 text-[var(--mac-text-tertiary)] opacity-60" />
                                  <p className="text-[12px] text-[var(--mac-text-secondary)]">
                                    {t("二进制文件，无法直接预览文本内容")}
                                  </p>
                                  <button
                                    onClick={() => handleDownloadFile(filePreview.path)}
                                    className="mac-btn-primary mt-1"
                                  >
                                    <Download className="w-3.5 h-3.5" />
                                    <span>{t("下载到本地")}</span>
                                  </button>
                                </div>
                              ) : (
                                <div className="flex-1 overflow-auto p-3 select-text">
                                  {filePreview.truncated && (
                                    <div className="mb-2 px-2.5 py-1 rounded bg-[var(--mac-orange-soft)] text-[var(--mac-orange)] text-[11px]">
                                      {t("仅显示前 256 KB 内容")}
                                    </div>
                                  )}
                                  <pre className="text-[11.5px] leading-relaxed font-mono text-[var(--mac-text)] whitespace-pre-wrap break-all m-0">
                                    {filePreview.content}
                                  </pre>
                                </div>
                              )}
                            </>
                          ) : null}
                        </div>
                      )}
                    </div>
                  )}

                  {/* In-app SSH Terminal (kept alive across host switches, supports duplicating & multi-pane split) */}
                  {(workspaceTab === "terminal" || workspaceTab === "split") &&
                    connectedIds.map((connId) => {
                      const srv = servers.find((s) => s.id === connId);
                      if (!srv) return null;
                      const isCurrent = connId === selectedServer.id;
                      const panes = terminalPanesByServer[connId]?.length
                        ? terminalPanesByServer[connId]
                        : [`pane-default-${connId}`];

                      const duplicatePane = () => {
                        setTerminalPanesByServer((prev) => {
                          const existing = prev[connId]?.length
                            ? prev[connId]
                            : [`pane-default-${connId}`];
                          if (existing.length >= 6) return prev;
                          return {
                            ...prev,
                            [connId]: [
                              ...existing,
                              `pane-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            ],
                          };
                        });
                      };

                      const closePane = (paneId: string) => {
                        setTerminalPanesByServer((prev) => {
                          const existing = prev[connId] ?? [];
                          const next = existing.filter((id) => id !== paneId);
                          if (next.length === 0) return prev;
                          return { ...prev, [connId]: next };
                        });
                      };

                      const gridClass =
                        panes.length === 1
                          ? "grid-cols-1 grid-rows-1"
                          : terminalSplitDir === "vertical"
                          ? "grid-cols-1 auto-rows-fr"
                          : panes.length === 2
                          ? "grid-cols-2 grid-rows-1"
                          : panes.length <= 4
                          ? "grid-cols-2 grid-rows-2"
                          : "grid-cols-3 grid-rows-2";

                      return (
                        <div
                          key={connId}
                          className={
                            isCurrent
                              ? `${
                                  workspaceTab === "split"
                                    ? "flex-1 min-w-0 min-h-[260px]"
                                    : "flex-1 min-w-0 min-h-0"
                                } grid ${gridClass} gap-px bg-white/10 overflow-hidden`
                              : "hidden"
                          }
                        >
                          {panes.map((paneId, idx) => (
                            <SshTerminal
                              key={paneId}
                              serverId={srv.id}
                              serverLabel={`${srv.username}@${srv.host}:${srv.port}`}
                              connected={true}
                              paneNumber={idx + 1}
                              totalPanes={panes.length}
                              splitDirection={terminalSplitDir}
                              onDuplicate={duplicatePane}
                              onToggleSplitDirection={() =>
                                setTerminalSplitDir((d) =>
                                  d === "horizontal" ? "vertical" : "horizontal"
                                )
                              }
                              onClose={panes.length > 1 ? () => closePane(paneId) : undefined}
                            />
                          ))}
                        </div>
                      );
                    })}
                </div>
              )}
            </>
          )}
        </section>
      </div>

      {/* Add / Edit Server Modal */}
      {serverModal.open && (
        <ServerFormModal
          groups={groups}
          initial={serverModal.editing}
          onClose={() => setServerModal({ open: false, editing: null })}
          onSaved={async (server) => {
            try {
              const snap = await invoke<RemoteServersSnapshot>("save_remote_server", {
                server,
              });
              applySnapshot(snap);
              setServerModal({ open: false, editing: null });
              if (!server.id) {
                const created = snap.servers[snap.servers.length - 1];
                if (created) setSelectedServerId(created.id);
              }
            } catch (err) {
              showToast("error", String(err));
            }
          }}
        />
      )}

      {/* Add / Rename Group Modal */}
      {groupModal.open && (
        <GroupFormModal
          initial={groupModal.editing}
          onClose={() => setGroupModal({ open: false, editing: null })}
          onSaved={async (group) => {
            try {
              const snap = await invoke<RemoteServersSnapshot>("save_server_group", {
                group,
              });
              applySnapshot(snap);
              setGroupModal({ open: false, editing: null });
            } catch (err) {
              showToast("error", String(err));
            }
          }}
        />
      )}

      {/* Native macOS Confirmation Sheet */}
      {confirmDialog && (
        <div
          className="mac-sheet-backdrop"
          onClick={() => setConfirmDialog(null)}
        >
          <div
            className="mac-sheet p-5 max-w-sm w-full space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="space-y-1.5">
              <h3 className="text-[14px] font-semibold text-[var(--mac-text)]">
                {confirmDialog.title}
              </h3>
              <p className="text-[12px] font-mono text-[var(--mac-text-secondary)] break-all whitespace-pre-line select-text">
                {confirmDialog.detail}
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDialog(null)}
                className="mac-btn-secondary"
              >
                {t("取消")}
              </button>
              <button
                type="button"
                onClick={async () => {
                  const fn = confirmDialog.onConfirm;
                  setConfirmDialog(null);
                  await fn();
                }}
                className={
                  confirmDialog.destructive === false
                    ? "mac-btn-primary"
                    : "mac-btn-destructive"
                }
              >
                {confirmDialog.confirmLabel ?? t("删除")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Folder / Rename Modal */}
      {promptModal?.open && selectedServer && (
        <TextPromptModal
          title={promptModal.kind === "mkdir" ? t("新建目录") : t("重命名")}
          placeholder={
            promptModal.kind === "mkdir" ? t("输入目录名称") : t("输入新名称")
          }
          initialValue={promptModal.initialValue}
          confirmLabel={promptModal.kind === "mkdir" ? t("创建") : t("保存")}
          onClose={() => setPromptModal(null)}
          onConfirm={async (val) => {
            const trimmed = val.trim();
            if (!trimmed) return;
            try {
              if (promptModal.kind === "mkdir") {
                const newDir = joinRemotePath(promptModal.targetPath, trimmed);
                await invoke("sftp_create_dir", {
                  serverId: selectedServer.id,
                  path: newDir,
                });
                await loadDirectory(selectedServer.id, promptModal.targetPath, false);
              } else {
                const parent = getParentPath(promptModal.targetPath);
                const newPath = joinRemotePath(parent, trimmed);
                await invoke("sftp_rename_entry", {
                  serverId: selectedServer.id,
                  oldPath: promptModal.targetPath,
                  newPath,
                });
                await loadDirectory(selectedServer.id, parent, false);
              }
              setPromptModal(null);
            } catch (err) {
              showToast("error", String(err));
            }
          }}
        />
      )}
    </div>
  );
};

/* ---------------- Sub-Modals ---------------- */

const ServerFormModal: React.FC<{
  groups: ServerGroup[];
  initial: RemoteServer | null;
  onClose: () => void;
  onSaved: (server: RemoteServer) => Promise<void>;
}> = ({ groups, initial, onClose, onSaved }) => {
  const { t } = useI18n();
  const [name, setName] = useState(initial?.name ?? "");
  const [groupId, setGroupId] = useState(initial?.group_id ?? groups[0]?.id ?? "default");
  const [host, setHost] = useState(initial?.host ?? "");
  const [port, setPort] = useState(String(initial?.port ?? 22));
  const [username, setUsername] = useState(initial?.username ?? "root");
  const [authType, setAuthType] = useState<ServerAuthType>(
    (initial?.auth_type as ServerAuthType) ?? "password"
  );
  const [password, setPassword] = useState("");
  const [showPwd, setShowPwd] = useState(false);
  const [privateKeyPath, setPrivateKeyPath] = useState(
    initial?.private_key_path ?? "~/.ssh/id_ed25519"
  );
  const [passphrase, setPassphrase] = useState("");
  const [defaultPath, setDefaultPath] = useState(initial?.default_remote_path ?? "~");
  const [note, setNote] = useState(initial?.note ?? "");
  const [saving, setSaving] = useState(false);

  const [removeCredential, setRemoveCredential] = useState(false);
  const canKeep = initial?.credential_id && authType === initial.auth_type &&
    host.trim() === initial.host && Number(port) === initial.port && username.trim() === initial.username &&
    (authType !== "key" || privateKeyPath.trim() === (initial.private_key_path ?? ""));
  const credentialHint = canKeep && !removeCredential
    ? t("留空保留钥匙串中的原凭据")
    : t("保存到 macOS 钥匙串");

  const handleBrowseKey = async () => {
    try {
      const picked = await invoke<string[]>("pick_local_files", {
        multiple: false,
        prompt: t("私钥文件"),
      });
      if (picked[0]) setPrivateKeyPath(picked[0]);
    } catch {
      // ignore
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!host.trim() || !username.trim()) return;
    setSaving(true);
    try {
      await onSaved({
        id: initial?.id ?? "",
        name: name.trim() || host.trim(),
        group_id: groupId,
        host: host.trim(),
        port: Math.max(1, Math.min(65535, Number(port) || 22)),
        username: username.trim(),
        auth_type: authType,
        password: authType === "password" ? (password || (removeCredential ? "" : null)) : null,
        private_key_path: authType === "key" ? privateKeyPath.trim() : null,
        passphrase: authType === "key" ? (passphrase || (removeCredential ? "" : null)) : null,
        default_remote_path: defaultPath.trim() || "~",
        note: note.trim() || null,
        last_connected_at_ms: initial?.last_connected_at_ms ?? null,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mac-sheet-backdrop" onClick={onClose}>
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md mac-sheet p-5 space-y-3.5 max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-[14px] font-semibold">
            {initial ? t("编辑服务器") : t("添加服务器")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="mac-btn-ghost p-1.5"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
              {t("名称")}
            </span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Prod Web 01"
              className="mac-input w-full px-2.5 py-1.5"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
              {t("所属分组")}
            </span>
            <select
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className="mac-input w-full px-2.5 py-1.5"
            >
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="grid grid-cols-3 gap-3">
          <label className="col-span-2 space-y-1">
            <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
              {t("主机地址")} *
            </span>
            <input
              required
              type="text"
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="192.168.1.100"
              className="mac-input w-full px-2.5 py-1.5 font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
              {t("端口")}
            </span>
            <input
              type="number"
              min={1}
              max={65535}
              value={port}
              onChange={(e) => setPort(e.target.value)}
              className="mac-input w-full px-2.5 py-1.5 font-mono"
            />
          </label>
        </div>

        <label className="block space-y-1">
          <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
            {t("用户名")} *
          </span>
          <input
            required
            type="text"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            placeholder="root"
            className="mac-input w-full px-2.5 py-1.5 font-mono"
          />
        </label>

        <div className="space-y-1.5">
          <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
            {t("认证方式")}
          </span>
          <div className="mac-segmented w-full">
            {(
              [
                ["password", t("密码")],
                ["key", t("私钥文件")],
                ["agent", t("SSH Agent")],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setAuthType(val)}
                className={`mac-segment-btn flex-1 ${
                  authType === val ? "mac-segment-btn-active" : ""
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {authType === "password" && (
          <label className="block space-y-1">
            <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
              {t("密码")}
            </span>
            <div className="relative">
              <input
                type={showPwd ? "text" : "password"}
                autoComplete="new-password"
                aria-label={t("密码")}
                placeholder={credentialHint}
                value={password}
                onChange={(e) => { setPassword(e.target.value); setRemoveCredential(false); }}
                className="mac-input w-full pl-2.5 pr-8 py-1.5 font-mono"
              />
              <button
                type="button"
                onClick={() => setShowPwd((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--mac-text-tertiary)] hover:text-[var(--mac-text)] cursor-pointer"
              >
                {showPwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
              </button>
            </div>
          </label>
        )}

        {authType === "key" && (
          <div className="space-y-2.5">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
                {t("私钥路径")}
              </span>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={privateKeyPath}
                  onChange={(e) => setPrivateKeyPath(e.target.value)}
                  className="mac-input flex-1 px-2.5 py-1.5 font-mono"
                />
                <button
                  type="button"
                  onClick={handleBrowseKey}
                  className="mac-btn-secondary shrink-0"
                >
                  {t("浏览…")}
                </button>
              </div>
            </label>
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
                {t("私钥口令（可选）")}
              </span>
              <input
                type="password"
                autoComplete="new-password"
                placeholder={credentialHint}
                value={passphrase}
                onChange={(e) => { setPassphrase(e.target.value); setRemoveCredential(false); }}
                className="mac-input w-full px-2.5 py-1.5 font-mono"
              />
            </label>
          </div>
        )}

        {canKeep && !(authType === "key" ? passphrase : password) && (
          <label className="flex items-center gap-2 text-[11px] text-[var(--mac-text-secondary)]">
            <input type="checkbox" checked={removeCredential}
              onChange={(e) => setRemoveCredential(e.target.checked)} />
            {t("移除已保存的凭据")}
          </label>
        )}
        {initial?.credential_id && !canKeep && (
          <p className="text-[11px] text-[var(--mac-text-secondary)]">
            {t("更改登录信息后需要重新填写凭据")}
          </p>
        )}

        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
              {t("默认远程目录")}
            </span>
            <input
              type="text"
              value={defaultPath}
              onChange={(e) => setDefaultPath(e.target.value)}
              placeholder="~"
              className="mac-input w-full px-2.5 py-1.5 font-mono"
            />
          </label>
          <label className="space-y-1">
            <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
              {t("备注（可选）")}
            </span>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="mac-input w-full px-2.5 py-1.5"
            />
          </label>
        </div>

        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="mac-btn-secondary">
            {t("取消")}
          </button>
          <button type="submit" disabled={saving} className="mac-btn-primary">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            <span>{t("保存")}</span>
          </button>
        </div>
      </form>
    </div>
  );
};

const GroupFormModal: React.FC<{
  initial: ServerGroup | null;
  onClose: () => void;
  onSaved: (group: ServerGroup) => Promise<void>;
}> = ({ initial, onClose, onSaved }) => {
  const { t } = useI18n();
  const [name, setName] = useState(initial?.name ?? "");
  const [color, setColor] = useState(initial?.color ?? "blue");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setSaving(true);
    try {
      await onSaved({
        id: initial?.id ?? "",
        name: name.trim(),
        color,
        order: initial?.order ?? 0,
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mac-sheet-backdrop" onClick={onClose}>
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xs mac-sheet p-5 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-[14px] font-semibold">
            {initial ? t("重命名分组") : t("新建分组")}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="mac-btn-ghost p-1.5"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <label className="block space-y-1">
          <span className="text-[11px] font-medium text-[var(--mac-text-secondary)]">
            {t("分组名称")}
          </span>
          <input
            autoFocus
            required
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="mac-input w-full px-2.5 py-1.5"
          />
        </label>

        <div className="flex items-center gap-2">
          {GROUP_COLORS.map((c) => (
            <button
              key={c.key}
              type="button"
              onClick={() => setColor(c.key)}
              className={`w-6 h-6 rounded-full flex items-center justify-center cursor-pointer transition ${
                color === c.key ? "ring-2 ring-offset-2 ring-offset-[var(--mac-card)] ring-[var(--mac-accent)]" : ""
              }`}
            >
              <span className={`w-4 h-4 rounded-full ${c.dot}`} />
            </button>
          ))}
        </div>

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="mac-btn-secondary">
            {t("取消")}
          </button>
          <button type="submit" disabled={saving} className="mac-btn-primary">
            <span>{t("保存")}</span>
          </button>
        </div>
      </form>
    </div>
  );
};

const TextPromptModal: React.FC<{
  title: string;
  placeholder: string;
  initialValue: string;
  confirmLabel: string;
  onClose: () => void;
  onConfirm: (value: string) => Promise<void>;
}> = ({ title, placeholder, initialValue, confirmLabel, onClose, onConfirm }) => {
  const { t } = useI18n();
  const [value, setValue] = useState(initialValue);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!value.trim()) return;
    setSubmitting(true);
    try {
      await onConfirm(value);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mac-sheet-backdrop" onClick={onClose}>
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xs mac-sheet p-5 space-y-4"
      >
        <div className="flex items-center justify-between">
          <h3 className="text-[14px] font-semibold">{title}</h3>
          <button
            type="button"
            onClick={onClose}
            className="mac-btn-ghost p-1.5"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <input
          autoFocus
          required
          type="text"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={placeholder}
          className="mac-input w-full px-2.5 py-1.5 font-mono"
        />

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="mac-btn-secondary">
            {t("取消")}
          </button>
          <button type="submit" disabled={submitting} className="mac-btn-primary">
            <span>{confirmLabel}</span>
          </button>
        </div>
      </form>
    </div>
  );
};
