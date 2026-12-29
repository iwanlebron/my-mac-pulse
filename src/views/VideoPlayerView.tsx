import React, { useEffect, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ExternalLink, FolderOpen } from "lucide-react";
import { useI18n } from "../i18n";
import { RecordingFile } from "../types";
import { formatBytes } from "../utils/format";

const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];

function readInitialFile(): RecordingFile | null {
  try {
    const raw = new URLSearchParams(window.location.search).get("file");
    if (!raw) return null;
    return JSON.parse(raw) as RecordingFile;
  } catch {
    return null;
  }
}

export const VideoPlayerView: React.FC = () => {
  const { t } = useI18n();
  const [file, setFile] = useState<RecordingFile | null>(() => readInitialFile());
  const [playbackRate, setPlaybackRate] = useState(1);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.playbackRate = playbackRate;
    }
  }, [playbackRate, file?.path]);

  useEffect(() => {
    const unlisten = listen<RecordingFile>("player://load", (ev) => {
      setFile(ev.payload);
    });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        getCurrentWindow().close().catch(() => {});
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unlisten.then((off) => off()).catch(() => {});
    };
  }, []);

  if (!file) {
    return (
      <div
        className="h-screen w-screen flex items-center justify-center text-[13px]"
        style={{ background: "var(--mac-console-bg)", color: "var(--mac-console-muted)" }}
      >
        {t("暂无录屏文件")}
      </div>
    );
  }

  return (
    <div
      className="h-screen w-screen flex flex-col overflow-hidden select-none"
      style={{ background: "var(--mac-console-bg)", color: "var(--mac-console-text)" }}
    >
      {/* Compact Top Bar */}
      <div
        data-tauri-drag-region
        className="h-10 shrink-0 px-3.5 flex items-center justify-between gap-2 border-b"
        style={{
          background: "var(--mac-console-header)",
          borderColor: "var(--mac-console-border)",
        }}
      >
        <div className="flex items-center gap-2 min-w-0 pointer-events-none">
          <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase bg-white/10 text-white/90 shrink-0">
            {file.ext}
          </span>
          <span className="text-[12px] font-medium text-white/90 truncate" title={file.name}>
            {file.name}
          </span>
          <span
            className="text-[11px] tabular-nums shrink-0"
            style={{ color: "var(--mac-console-muted)" }}
          >
            {formatBytes(file.size_bytes)}
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {file.ext !== "gif" && (
            <div className="flex items-center gap-0.5 bg-white/5 rounded-[7px] p-0.5 mr-1">
              {PLAYBACK_RATES.map((rate) => (
                <button
                  key={rate}
                  onClick={() => setPlaybackRate(rate)}
                  className={`px-1.5 py-0.5 rounded-[5px] text-[10.5px] font-medium tabular-nums transition cursor-pointer ${
                    playbackRate === rate
                      ? "bg-[var(--mac-accent)] text-white"
                      : "text-white/70 hover:text-white hover:bg-white/10"
                  }`}
                  title={t("倍速播放")}
                >
                  {rate}x
                </button>
              ))}
            </div>
          )}
          <button
            onClick={() => invoke("reveal_in_finder", { path: file.path }).catch(() => {})}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[7px] text-[11px] text-white/80 hover:text-white hover:bg-white/10 transition cursor-pointer"
            title={t("在 Finder 中显示")}
          >
            <FolderOpen className="w-3.5 h-3.5" />
          </button>
          <button
            onClick={() => invoke("open_recording_file", { path: file.path }).catch(() => {})}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[7px] text-[11px] text-white/80 hover:text-white hover:bg-white/10 transition cursor-pointer"
            title={t("用外部应用打开")}
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>{t("外部打开")}</span>
          </button>
        </div>
      </div>

      {/* Media Canvas */}
      <div className="flex-1 min-h-0 flex items-center justify-center bg-black p-2">
        {file.ext === "gif" ? (
          <img
            key={file.path}
            src={convertFileSrc(file.path)}
            alt={file.name}
            className="max-w-full max-h-full object-contain rounded"
          />
        ) : (
          <video
            ref={videoRef}
            key={file.path}
            src={convertFileSrc(file.path)}
            controls
            autoPlay
            playsInline
            onLoadedMetadata={() => {
              if (videoRef.current) videoRef.current.playbackRate = playbackRate;
            }}
            className="w-full h-full object-contain bg-black"
          />
        )}
      </div>
    </div>
  );
};
