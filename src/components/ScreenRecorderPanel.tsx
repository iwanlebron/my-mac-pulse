import React, { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  Check,
  Copy,
  Crop,
  EyeOff,
  Film,
  FolderOpen,
  Loader2,
  Mic,
  Monitor,
  MousePointerClick,
  Play,
  RefreshCw,
  Settings,
  Square,
  Trash2,
  Video,
  Volume2,
} from "lucide-react";
import { useI18n } from "../i18n";
import {
  RecorderStatus,
  RecordingFile,
  RecordingFinishedEvent,
  RecordingRegion,
  StartRecordingOptions,
} from "../types";
import { formatBytes } from "../utils/format";

function formatElapsed(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(mins).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function formatFileTime(ms: number, locale: "zh-CN" | "en"): string {
  if (!ms) return "";
  return new Date(ms).toLocaleString(locale, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const DURATION_PRESETS: Array<{ labelKey: string; seconds: number | null }> = [
  { labelKey: "不限", seconds: null },
  { labelKey: "15 秒", seconds: 15 },
  { labelKey: "30 秒", seconds: 30 },
  { labelKey: "60 秒", seconds: 60 },
  { labelKey: "5 分钟", seconds: 300 },
];

export const ScreenRecorderPanel: React.FC = () => {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<RecorderStatus | null>(null);
  const [recordings, setRecordings] = useState<RecordingFile[]>([]);
  const [loading, setLoading] = useState(true);

  // Recording options
  const [mode, setMode] = useState<"fullscreen" | "selection">("fullscreen");
  const [displayIndex, setDisplayIndex] = useState<number>(1);
  const [captureMic, setCaptureMic] = useState(false);
  const [captureSystemAudio, setCaptureSystemAudio] = useState(false);
  const [showClicks, setShowClicks] = useState(true);
  const [showCursor, setShowCursor] = useState(true);
  const [hideWindow, setHideWindow] = useState(false);
  const [maxDurationSec, setMaxDurationSec] = useState<number | null>(null);

  // Live timer & transient feedback
  const [elapsedSec, setElapsedSec] = useState(0);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [convertingKey, setConvertingKey] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const pendingOptionsRef = useRef<Omit<StartRecordingOptions, "region"> | null>(null);

  const showNotice = useCallback((kind: "info" | "error", text: string) => {
    setNotice({ kind, text });
    window.setTimeout(() => {
      setNotice((prev) => (prev?.text === text ? null : prev));
    }, 4000);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [s, list] = await Promise.all([
        invoke<RecorderStatus>("get_recorder_status"),
        invoke<RecordingFile[]>("list_recordings"),
      ]);
      setStatus(s);
      setRecordings(list);
      if (s.display_count > 0 && displayIndex > s.display_count) {
        setDisplayIndex(1);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  }, [displayIndex]);

  useEffect(() => {
    refreshAll();

    const unlistenState = listen<RecorderStatus>("recorder://state", (ev) => {
      setStatus(ev.payload);
    });
    const unlistenFinished = listen<RecordingFinishedEvent>("recorder://finished", (ev) => {
      const payload = ev.payload;
      refreshAll();
      if (payload.error) {
        showNotice("error", `${t("录屏失败:")} ${payload.error}`);
      } else if (payload.cancelled) {
        showNotice("info", t("已取消录屏"));
      } else if (payload.file) {
        showNotice("info", `${t("录屏已保存:")} ${payload.file.name}`);
      }
    });
    const unlistenRegion = listen<RecordingRegion | null>("recorder://region-selected", async (ev) => {
      const baseOptions = pendingOptionsRef.current;
      pendingOptionsRef.current = null;
      const region = ev.payload;
      if (!region || !baseOptions) {
        setBusyAction(null);
        return;
      }
      setBusyAction("start");
      try {
        const next = await invoke<RecorderStatus>("start_screen_recording", {
          options: { ...baseOptions, region },
        });
        setStatus(next);
      } catch (err) {
        showNotice("error", String(err));
      } finally {
        setBusyAction(null);
      }
    });

    return () => {
      unlistenState.then((off) => off()).catch(() => {});
      unlistenFinished.then((off) => off()).catch(() => {});
      unlistenRegion.then((off) => off()).catch(() => {});
    };
  }, [refreshAll, showNotice, t]);

  useEffect(() => {
    if (!status?.recording || !status.started_at_ms) {
      setElapsedSec(0);
      return;
    }
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - status.started_at_ms!) / 1000)));
    };
    update();
    const id = window.setInterval(update, 500);
    return () => window.clearInterval(id);
  }, [status?.recording, status?.started_at_ms]);

  const handleStart = async () => {
    const baseOptions: Omit<StartRecordingOptions, "region"> = {
      mode,
      display_index: displayIndex,
      capture_mic: captureMic,
      capture_system_audio: captureSystemAudio,
      show_clicks: showClicks,
      show_cursor: showCursor,
      max_duration_sec: maxDurationSec,
      hide_window: hideWindow,
    };

    if (mode === "selection") {
      setBusyAction("select");
      pendingOptionsRef.current = baseOptions;
      try {
        await invoke("open_region_selector", { displayIndex });
      } catch (err) {
        pendingOptionsRef.current = null;
        setBusyAction(null);
        showNotice("error", String(err));
      }
      return;
    }

    setBusyAction("start");
    try {
      const next = await invoke<RecorderStatus>("start_screen_recording", {
        options: baseOptions,
      });
      setStatus(next);
    } catch (err) {
      showNotice("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleStop = async () => {
    setBusyAction("stop");
    try {
      await invoke("stop_screen_recording");
    } catch (err) {
      showNotice("error", String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const handleConvert = async (file: RecordingFile, targetFormat: "mp4" | "gif") => {
    const key = `${file.path}:${targetFormat}`;
    setConvertingKey(key);
    try {
      const created = await invoke<RecordingFile>("convert_recording", {
        path: file.path,
        targetFormat,
      });
      await refreshAll();
      showNotice("info", `${t("转换完成:")} ${created.name}`);
    } catch (err) {
      showNotice("error", String(err));
    } finally {
      setConvertingKey(null);
    }
  };

  const handlePlay = async (path: string) => {
    try {
      await invoke("open_video_player", { path });
    } catch (err) {
      showNotice("error", String(err));
    }
  };

  const handleReveal = async (path: string) => {
    try {
      await invoke("reveal_in_finder", { path });
    } catch (err) {
      showNotice("error", String(err));
    }
  };

  const handleDelete = async (path: string) => {
    try {
      const updated = await invoke<RecordingFile[]>("delete_recording_file", { path });
      setRecordings(updated);
    } catch (err) {
      showNotice("error", String(err));
    }
  };

  const handleCopyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      window.setTimeout(() => {
        setCopiedPath((prev) => (prev === path ? null : prev));
      }, 1400);
    } catch {
      // ignore
    }
  };

  const handleOpenFolder = async () => {
    try {
      await invoke("open_recordings_folder");
    } catch (err) {
      showNotice("error", String(err));
    }
  };

  const handleOpenSettings = async () => {
    try {
      await invoke("open_screen_recording_settings");
    } catch (err) {
      showNotice("error", String(err));
    }
  };

  const isRecording = Boolean(status?.recording);
  const displayCount = status?.display_count ?? 1;

  return (
    <div className="space-y-4">
      {/* Permission Banner */}
      {status && !status.has_permission && (
        <div className="mac-banner mac-banner-warning !items-start flex-wrap">
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="text-[12px] space-y-0.5">
              <div className="font-semibold text-[var(--mac-text)]">{t("需要屏幕录制权限")}</div>
              <div className="text-[var(--mac-text-secondary)] font-normal">
                {t("首次录屏请在「系统设置 → 隐私与安全性 → 录屏与系统录音」中允许 MyMacPulse")}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button onClick={handleOpenSettings} className="mac-btn-primary py-1 px-2.5 text-[11.5px]">
              <Settings className="w-3.5 h-3.5" />
              <span>{t("打开系统设置")}</span>
            </button>
            <button onClick={refreshAll} className="mac-btn-secondary py-1 px-2.5 text-[11.5px]">
              <RefreshCw className="w-3.5 h-3.5" />
              <span>{t("重新检测")}</span>
            </button>
          </div>
        </div>
      )}

      {/* Toast Notice */}
      {notice && (
        <div
          className={`mac-banner ${
            notice.kind === "error" ? "mac-banner-error" : "mac-banner-info"
          }`}
        >
          <span className="truncate">{notice.text}</span>
        </div>
      )}

      {/* Main Recorder Control Card */}
      <div className="mac-card p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            {/* Mode Switcher */}
            <div className="mac-segmented">
              <button
                disabled={isRecording}
                onClick={() => setMode("fullscreen")}
                className={`mac-segment-btn inline-flex items-center gap-1.5 ${
                  mode === "fullscreen" ? "mac-segment-btn-active" : ""
                }`}
              >
                <Monitor className="w-3.5 h-3.5" />
                <span>{t("全屏录制")}</span>
              </button>
              <button
                disabled={isRecording}
                onClick={() => setMode("selection")}
                className={`mac-segment-btn inline-flex items-center gap-1.5 ${
                  mode === "selection" ? "mac-segment-btn-active" : ""
                }`}
              >
                <Crop className="w-3.5 h-3.5" />
                <span>{t("框选区域")}</span>
              </button>
            </div>

            {/* Display Picker (when multiple monitors) */}
            {displayCount > 1 && (
              <div className="mac-segmented">
                {Array.from({ length: displayCount }, (_, idx) => idx + 1).map((idx) => (
                  <button
                    key={idx}
                    disabled={isRecording}
                    onClick={() => setDisplayIndex(idx)}
                    className={`mac-segment-btn px-2 py-0.5 text-[11px] ${
                      displayIndex === idx ? "mac-segment-btn-active" : ""
                    }`}
                  >
                    {t("屏幕")} {idx}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Primary Action Button */}
          <div className="flex items-center gap-3">
            {isRecording && (
              <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-[var(--mac-red-soft)] text-[var(--mac-red)] text-[12px] font-semibold tabular-nums">
                <span className="w-2 h-2 rounded-full bg-[var(--mac-red)] animate-pulse" />
                <span>
                  {formatElapsed(elapsedSec)}
                  {status?.max_duration_sec ? ` / ${formatElapsed(status.max_duration_sec)}` : ""}
                </span>
              </div>
            )}

            {isRecording ? (
              <button
                disabled={busyAction !== null}
                onClick={handleStop}
                className="mac-btn-destructive"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>{t("停止录屏")}</span>
              </button>
            ) : (
              <button
                disabled={busyAction !== null}
                onClick={handleStart}
                className="mac-btn-destructive"
              >
                <Video className="w-3.5 h-3.5" />
                <span>{t("开始录屏")}</span>
              </button>
            )}
          </div>
        </div>

        {/* Options Row */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-[var(--mac-divider)]">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              disabled={isRecording}
              onClick={() => setCaptureMic((v) => !v)}
              className={`mac-btn-toggle ${captureMic ? "mac-btn-toggle-active" : ""}`}
            >
              <Mic className="w-3.5 h-3.5" />
              <span>{t("麦克风")}</span>
            </button>

            <button
              disabled={isRecording}
              onClick={() => setCaptureSystemAudio((v) => !v)}
              className={`mac-btn-toggle ${captureSystemAudio ? "mac-btn-toggle-active" : ""}`}
            >
              <Volume2 className="w-3.5 h-3.5" />
              <span>{t("系统音频")}</span>
            </button>

            <button
              disabled={isRecording}
              onClick={() => setShowClicks((v) => !v)}
              className={`mac-btn-toggle ${showClicks ? "mac-btn-toggle-active" : ""}`}
            >
              <MousePointerClick className="w-3.5 h-3.5" />
              <span>{t("高亮点击")}</span>
            </button>

            <button
              disabled={isRecording}
              onClick={() => setShowCursor((v) => !v)}
              className={`mac-btn-toggle ${showCursor ? "mac-btn-toggle-active" : ""}`}
            >
              <span>{t("显示光标")}</span>
            </button>

            <button
              disabled={isRecording}
              onClick={() => setHideWindow((v) => !v)}
              className={`mac-btn-toggle ${hideWindow ? "mac-btn-toggle-active" : ""}`}
            >
              <EyeOff className="w-3.5 h-3.5" />
              <span>{t("录制时隐藏窗口")}</span>
            </button>
          </div>

          {/* Max Duration Presets */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-[var(--mac-text-tertiary)]">{t("定时停止")}</span>
            <div className="mac-segmented">
              {DURATION_PRESETS.map((preset) => (
                <button
                  key={preset.labelKey}
                  disabled={isRecording}
                  onClick={() => setMaxDurationSec(preset.seconds)}
                  className={`mac-segment-btn px-2 py-0.5 text-[11px] ${
                    maxDurationSec === preset.seconds ? "mac-segment-btn-active" : ""
                  }`}
                >
                  {t(preset.labelKey as any)}
                </button>
              ))}
            </div>
          </div>
        </div>

        {/* Helpful Hint */}
        <div className="text-[11.5px] text-[var(--mac-text-tertiary)] flex flex-wrap items-center justify-between gap-2">
          <span>
            {mode === "selection"
              ? t("点击「开始录屏」后拖动鼠标框选区域，松开即开始录制，按 Esc 可取消")
              : t("基于 macOS 原生硬件编码录制（.mov），点击「停止录屏」即可保存")}
          </span>
          {status?.save_dir && (
            <span className="font-mono text-[11px] truncate max-w-[320px]" title={status.save_dir}>
              {status.save_dir}
            </span>
          )}
        </div>
      </div>

      {/* Recent Recordings List */}
      <div className="mac-card p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Film className="w-4 h-4 text-[var(--mac-purple)]" />
            <span className="text-[13px] font-semibold text-[var(--mac-text)]">
              {t("最近录屏")}
            </span>
            <span className="text-[11px] text-[var(--mac-text-tertiary)] tabular-nums">
              ({recordings.length})
            </span>
            {status && (
              <span
                className="text-[10.5px] px-2 py-0.5 rounded-full font-medium"
                style={{
                  background: status.has_ffmpeg ? "var(--mac-green-soft)" : "var(--mac-hover)",
                  color: status.has_ffmpeg ? "var(--mac-green)" : "var(--mac-text-tertiary)",
                }}
              >
                {status.has_ffmpeg
                  ? t("ffmpeg 已就绪 · 支持转 MP4 / GIF")
                  : t("未检测到 ffmpeg · 可在 Homebrew 安装以支持转 MP4 / GIF")}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button onClick={handleOpenFolder} className="mac-btn-secondary py-1 px-2.5 text-[11.5px]">
              <FolderOpen className="w-3.5 h-3.5" />
              <span>{t("打开目录")}</span>
            </button>
            <button onClick={refreshAll} className="mac-btn-secondary py-1 px-2 text-[11.5px]">
              <RefreshCw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {loading ? (
          <div className="mac-empty-state">
            <div className="text-[12px] text-[var(--mac-text-tertiary)]">
              {t("正在加载录屏记录…")}
            </div>
          </div>
        ) : recordings.length === 0 ? (
          <div className="mac-empty-state">
            <div className="mac-empty-icon">
              <Film className="w-5 h-5" />
            </div>
            <div className="text-[13px] font-medium text-[var(--mac-text-secondary)]">
              {t("暂无录屏文件")}
            </div>
            <div className="text-[11.5px] text-[var(--mac-text-tertiary)] mt-1">
              {t("录制的视频将自动保存在 ~/Movies/MyMacPulse 目录中")}
            </div>
          </div>
        ) : (
          <div className="divide-y divide-[var(--mac-divider)]">
            {recordings.map((file) => {
              const mp4Busy = convertingKey === `${file.path}:mp4`;
              const gifBusy = convertingKey === `${file.path}:gif`;
              const anyBusy = convertingKey !== null;
              const badgeStyle =
                file.ext === "gif"
                  ? { background: "var(--mac-orange-soft)", color: "var(--mac-orange)" }
                  : file.ext === "mp4"
                    ? { background: "var(--mac-green-soft)", color: "var(--mac-green)" }
                    : { background: "var(--mac-purple-soft)", color: "var(--mac-purple)" };

              return (
                <div
                  key={file.path}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-2.5"
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase shrink-0"
                      style={badgeStyle}
                    >
                      {file.ext}
                    </span>
                    <div className="min-w-0">
                      <div
                        className="text-[12.5px] font-medium text-[var(--mac-text)] truncate"
                        title={file.name}
                      >
                        {file.name}
                      </div>
                      <div className="text-[11px] text-[var(--mac-text-tertiary)] tabular-nums flex items-center gap-2">
                        <span>{formatBytes(file.size_bytes)}</span>
                        <span>·</span>
                        <span>{formatFileTime(file.created_at_ms, locale)}</span>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => handlePlay(file.path)}
                      className="mac-btn-secondary py-1 px-2 text-[11px]"
                      title={t("播放")}
                    >
                      <Play className="w-3 h-3" />
                      <span>{t("播放")}</span>
                    </button>

                    {status?.has_ffmpeg && file.ext === "mov" && (
                      <button
                        disabled={anyBusy}
                        onClick={() => handleConvert(file, "mp4")}
                        className="mac-btn-secondary py-1 px-2 text-[11px] disabled:opacity-50"
                      >
                        {mp4Busy && <Loader2 className="w-3 h-3 animate-spin" />}
                        <span>{t("转 MP4")}</span>
                      </button>
                    )}

                    {status?.has_ffmpeg && (file.ext === "mov" || file.ext === "mp4") && (
                      <button
                        disabled={anyBusy}
                        onClick={() => handleConvert(file, "gif")}
                        className="mac-btn-secondary py-1 px-2 text-[11px] disabled:opacity-50"
                      >
                        {gifBusy && <Loader2 className="w-3 h-3 animate-spin" />}
                        <span>{t("转 GIF")}</span>
                      </button>
                    )}

                    <button
                      onClick={() => handleCopyPath(file.path)}
                      className="mac-btn-ghost p-1.5"
                      title={t("复制路径")}
                    >
                      {copiedPath === file.path ? (
                        <Check className="w-3.5 h-3.5 text-[var(--mac-green)]" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                    </button>

                    <button
                      onClick={() => handleReveal(file.path)}
                      className="mac-btn-ghost p-1.5"
                      title={t("在 Finder 中显示")}
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>

                    <button
                      onClick={() => handleDelete(file.path)}
                      className="mac-btn-ghost p-1.5 hover:text-[var(--mac-red)]"
                      title={t("删除")}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
